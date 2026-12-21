import fcntl,json,os,sqlite3,sys,tempfile,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"packages/agent-fast/scripts"))
import fast_stats as m

class Stats(unittest.TestCase):
    def setUp(self):
        w=tempfile.TemporaryDirectory()
        self.addCleanup(w.cleanup)
        m.H=Path(w.name).resolve()
        m.DATA=m.H/"stats-v1"
        self.r={"id":"1:2","git":"1:3"}
        self.d=m.DATA/"codex-0"
    def test_grant(self):
        op=lambda c:m.control(self.d,self.r,c)
        op("enable")
        self.assertEqual((self.d/"events").stat().st_mode&0o777,0o600)
        lock=os.open(m.DATA,os.O_RDONLY)
        try:
            fcntl.flock(lock,fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):op("clear")
        finally: os.close(lock)
        op("pause")
        self.assertFalse((self.d/"on").exists())
        op("enable")
        (self.d/"events").write_bytes(b"x")
        op("clear")
        self.assertEqual((self.d/"events").stat().st_size,0)
        op("revoke")
        self.assertFalse(self.d.exists())
    def test_events(self):
        line=json.dumps(dict(v=1,id="1"*36,minute=1,host="pi",kind="page",linked=0,us=2,pageBody=42)).encode()+b"\n"
        s=m.C()
        self.assertEqual(len(list(m.parse(line*2+b"{}\n"+line[:-3],"pi",60000,120000,s))),1)
        self.assertEqual((s["invalid"],s["duplicates"]),(2,1))
        self.assertFalse(list(m.parse(line,"pi",0,60000,s)))
    def test_scoped_pages(self):
        m.control(self.d,self.r,"enable")
        def event(n,kind="page",**kw):
            return dict(v=1,id=str(n)*36,host="codex",linked=0,minute=1,kind=kind,us=1,returned=1,**kw)
        original=event(1,"run_checks",defaultBytes=100,foldedBytes=30,wireDelta=73,frameTotal=6)
        def page(n,seq,unique=3):
            return event(n,parent=original["id"],pageSeq=seq,pageBody=40,pageWire=52,pageBytes=3,pageUnique=unique)
        a,b,retry=page(2,1),page(3,2),page(4,3,0)
        def report(rows,end=120000):
            (self.d/"events").write_text("".join(json.dumps(r)+"\n" for r in rows))
            return m.fast({},"codex",[(0,self.r)],0,end)
        ok=report([original,a,b,b,retry])
        self.assertEqual((ok["matchedGroups"],ok["text_delta_bytes"],ok["rpc_delta_bytes"]),(1,-50,-83))
        self.assertEqual((ok["health"]["duplicates"],ok["health"]["overlapPages"]),(1,1))
        self.assertIsNone(ok["coverage"])
        for rows in ([],[a],[original],[original,a],[original,a,dict(b,minute=2)],[original,a,b,dict(retry,minute=2)],
                     [original,a,dict(b,parent="9"*36)],[original,a,dict(b,pageSeq=3)],
                     [dict(original,defaultBytes=0),a,b],[original,a,b,dict(retry,priorDrops=1)]):
            f=report(rows)
            self.assertIsNone(f["text_delta_bytes"])
            self.assertIsNone(f["rpc_delta_bytes"])
            self.assertIn("覆盖未知",f["status"])
        f=report([original,a,dict(b,minute=2)],180000)
        self.assertEqual(f["text_delta_bytes"],-10)
        m.control(self.d,self.r,"pause")
        self.assertEqual(m.fast({},"codex",[(0,self.r)],0,180000)["on"],0)

    def test_projection(self):
        db=m.H/"db"
        c=sqlite3.connect(db)
        c.executescript("""create table agent_session_records(session_id,record_json);
          create table journal_chat_state(session_id,epoch);
          create table journal_items(session_id,epoch,item_id,revision,kind,turn_item_id,hidden,payload_json,primary key(session_id,epoch,item_id));""")
        for h in ["local","remote"]:
            c.execute("insert into agent_session_records values(?,?)",(h,json.dumps(dict(provider="pi",location=dict(executionHostId=h,workspaceId="a::/x")))))
            c.execute("insert into journal_chat_state values(?,1)",(h,))
            for e in [0,1]:
                for n,k,ts in [(1,"turn",5),(2,"tool-call",6),(3,"turn",7)]:
                    for rev in (1,2):
                        c.execute("insert or replace into journal_items values(?,?,?,?,?,?,?,?)",(h,e,n,rev,k,1,0,json.dumps(dict(body=dict(name="run_checks",input=dict(replay=None)),observedAt=ts))))
        c.commit()
        view=lambda:m.chat(db,["pi"],{"/x"},5,7)["pi"]
        self.assertEqual((view()["turns"],view()["linked_turn"],view()["tools"]),(1,1,1))
        c.execute("update journal_items set hidden=1 where item_id=1")
        c.commit()
        self.assertEqual((view()["turns"],view()["linked_turn"]),(0,0))
        c.close()
if __name__=="__main__":unittest.main()
