"""Local Fast v1 events and a separate, read-only snapshot of Orca Chat."""
import argparse, collections, datetime as dt, fcntl, html, json, os, re, sqlite3, stat, sys
from pathlib import Path

H = Path.home()
BASE = H / ".local/share/agent-fast"
DATA = BASE / "stats-v1"
HOSTS = ("codex", "antigravity", "dsh", "pi")
KINDS = "context snapshot run_checks page batch_search quick_outline apply_edits read_slices".split()
FIELDS = set("priorDrops candidate authorized tracked filtered duplicate generated timeout error rejected cacheHit cacheLookup planned executed failed passed cancelled skipped rawBytes defaultBytes foldedBytes pageBytes pageUnique pageBody returned outputBytes exitNonzero incomplete unknown wireDelta pageWire".split())
META = set("v id minute host kind linked us".split())
C = collections.Counter

def require(b):
    if not b:
        raise ValueError("unsafe or changed scope")

def secure(p, directory=False, private=True):
    s=p.lstat()
    require(p.resolve()==p and s.st_uid==os.getuid() and not s.st_mode & (0o077 if private else 0o022))
    require(stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode) and s.st_nlink==1)
    return f"{s.st_dev}:{s.st_ino}"

def read(p,limit=32768):
    key=secure(p)
    fd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(fd,"rb") as f:
        s=os.fstat(fd)
        require(key==f"{s.st_dev}:{s.st_ino}" and s.st_size<=limit)
        return f.read(limit)

def create(p,b):
    with os.fdopen(os.open(p,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600),"wb") as f:
        f.write(b)

def binding(r):
    return (r["id"]+" "+r["git"]).encode()

def roots(r):
    p=Path(r["path"])
    require(secure(p,True,False)==r["id"] and secure(p/".git",True,False)==r["git"])
    result={str(p)}
    parent=H/"orca/workspaces"/p.name
    for f in parent.glob("*/.git"):
        try:
            secure(f.parent,True,False); secure(f,False,False)
            require(f.stat().st_size<4096)
            ref=f.read_text().rstrip()
            d=Path(ref[8:])
            require(ref.startswith("gitdir: ") and d.parent==p/".git/worktrees")
            secure(d,True,False)
            for k,v in [("gitdir",str(f)),("commondir","../..")]:
                secure(d/k,False,False)
                require((d/k).read_text().rstrip()==v)
            result.add(str(f.parent))
        except (OSError,ValueError):
            continue
    return result

def control(d,r,cmd):
    if cmd=="enable":
        DATA.mkdir(mode=0o700,exist_ok=True)
    secure(DATA,True)
    lock=os.open(DATA,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if cmd=="enable" and not d.exists():
            d.mkdir(mode=0o700)
            create(d/"events",b"")
            create(d/"off",binding(r))
        secure(d,True)
        on,off=d/"on",d/"off"
        current=on if on.exists() else off
        require(not os.path.lexists(off if current==on else on))
        require(read(current)==binding(r))
        if cmd in ("pause","clear","revoke") and current==on:
            on.rename(off)
        if cmd=="enable":
            secure(d/"events")
            if current==off: off.rename(on)
        if cmd in ("clear","revoke"):
            secure(d/"events")
            (d/"events").unlink()
            if cmd=="clear":create(d/"events",b"")
            else:
                off.unlink()
                d.rmdir()
    finally:os.close(lock)

def parse(b,h,start,end,stats):
    seen=set()
    for line in b.splitlines(keepends=True):
        try:
            require(line.endswith(b"\n") and len(line)<2048)
            x=json.loads(line)
            require(type(x)==dict and META<=x.keys()<=META|FIELDS|{"parent","frameTotal","pageSeq"} and x["v"]==1 and x["kind"] in KINDS and x["host"]==h and x["linked"] in (0,1))
            require(re.fullmatch("[a-f0-9-]{36}",x["id"]))
            if "parent" in x:
                require(x["kind"]=="page" and re.fullmatch("[a-f0-9-]{36}",x["parent"]))
            require(all(type(v)==int and abs(v)<2**53 and (k=="wireDelta" or v>=0) for k,v in x.items() if k not in ("kind","host","id","parent")))
            if x["id"] in seen: stats["duplicates"]+=1;continue
            seen.add(x["id"])
            if start<=x["minute"]*60000<end:yield x
        except (ValueError,TypeError,RecursionError):
            stats["invalid"]+=1

def paired(records,s,outside):
    # Restrict links to this file and window. Count every returned page, including
    # repeated offsets, but require complete unique byte coverage and no sequence gaps.
    groups=collections.defaultdict(list)
    originals={}
    for x in records:
        if x["kind"]=="run_checks" and x.get("foldedBytes"):
            originals[x["id"]]=x
        if x["kind"]=="page":
            if x.get("pageBytes",0)>x.get("pageUnique",0):s["overlapPages"]+=1
            if x.get("parent"):groups[x["parent"]].append(x)
            else:s["unlinkedPages"]+=1
    for key,x in originals.items():
        pages=groups.pop(key,[])
        if key in outside:
            s["crossWindow"]+=1
            continue
        if not x.get("defaultBytes") or not x.get("frameTotal") or not x.get("returned") or x.get("error"):
            s["missingBaseline"]+=1
            continue
        if not pages or any(not p.get("returned") or not p.get("pageBody") or p.get("error") or
                p.get("linked")!=x["linked"] or not 0<=p.get("pageUnique",-1)<=p.get("pageBytes",0) for p in pages) or (
                sorted(p.get("pageSeq",0) for p in pages)!=list(range(1,len(pages)+1)) or
                sum(p["pageUnique"] for p in pages)!=x["frameTotal"]):
            s["partialGroups"]+=1
            continue
        s["matchedGroups"]+=1
        s["bodyDiff"]+=x["defaultBytes"]-x["foldedBytes"]-sum(p["pageBody"] for p in pages)
        if "wireDelta" in x and all(p.get("pageWire") for p in pages):
            s["wireGroups"]+=1
            s["wireDiff"]+=x["wireDelta"]-sum(p["pageWire"] for p in pages)
    s["unlinkedPages"]+=sum(map(len,groups.values()))

def fast(cfg,h,items,start,end):
    s=C();timings=[]
    for i,r in items:
        d=DATA/f"{h}-{i}"
        try:
            if not os.path.lexists(d):s["off"]+=1;continue
            secure(DATA,True);secure(d,True)
            flag="on" if (d/"on").exists() else "off"
            require(read(d/flag)==binding(r))
            s[flag]+=1
            b=read(d/"events",9*1024*1024)
            if len(b)>=8388608:s["full"]+=1
            records=[];outside=set()
            for x in parse(b,h,0,2**80,s):
                if start<=x["minute"]*60000<end:records.append(x)
                elif x.get("parent"):outside.add(x["parent"])
            paired(records,s,outside)
            for x in records:
                s[x["kind"]]+=1;s["attempts"]+=1;s["linked"]+=x["linked"]
                if x["kind"]=="context":timings.append(x["us"])
                s.update({k:v for k,v in x.items() if k in FIELDS})
        except (OSError,ValueError):s["unreadable"]+=1
    row={"on":s["on"],"off":s["off"],"events":s["attempts"],"health":{k:s[k] for k in ("invalid","duplicates","priorDrops","full","unreadable")}}
    if s["attempts"]:
        row.update({k:s[k] for k in KINDS+sorted(FIELDS)+["linked"] if k in s})
        if timings:row["context_p95_us"]=sorted(timings)[(95*len(timings)-1)//100]
    row["coverage"]=None
    row["health"].update({k:s[k] for k in ("unlinkedPages","partialGroups","missingBaseline","crossWindow","overlapPages")})
    row["matchedGroups"]=s["matchedGroups"]
    row["text_delta_bytes"]=row["rpc_delta_bytes"]=None
    gaps=[k for k,v in row["health"].items() if v and k not in ("duplicates","overlapPages")]
    if s["matchedGroups"] and not gaps:
        row["text_delta_bytes"]=s["bodyDiff"]
        if h in HOSTS[:2] and s["wireGroups"]==s["matchedGroups"]:row["rpc_delta_bytes"]=s["wireDiff"]
    row["status"]="覆盖未知 · "+("存在缺口 "+",".join(gaps) if gaps else
        "仅已关联回取样本" if s["matchedGroups"] else "无可比完整回取")
    return row

SQL="""
SELECT j.session_id,j.epoch,j.item_id,j.revision,j.kind,j.turn_item_id,
 json_extract(r.record_json,'$.provider'),json_extract(r.record_json,'$.location.workspaceId'),
 json_extract(j.payload_json,'$.body.startedAt'),json_extract(j.payload_json,'$.body.completedAt'),
 json_extract(j.payload_json,'$.body.contextUsage.used.kind'),
 json_extract(j.payload_json,'$.body.contextUsage.used.usedTokens'),
 json_extract(j.payload_json,'$.body.name') IN ('agent-fast/run_checks','mcp_agent-fast_fast_run_checks','mcp__agent_fast__run_checks','run_checks','mcp_agy-fast_fast_run_checks'),
 json_type(j.payload_json,'$.body.input.replay')='text',
 json_extract(j.payload_json,'$.observedAt'), t.item_id is not null
FROM journal_items j JOIN agent_session_records r USING(session_id)
JOIN journal_chat_state cs ON cs.session_id=j.session_id AND cs.epoch=j.epoch
LEFT JOIN journal_items t ON t.session_id=j.session_id AND t.epoch=j.epoch AND t.item_id=j.turn_item_id AND t.kind='turn' AND t.hidden=0
WHERE j.hidden=0 AND j.kind IN ('turn','tool-call') AND json_extract(r.record_json,'$.location.executionHostId')='local'
AND json_extract(j.payload_json,'$.observedAt')>=? AND json_extract(j.payload_json,'$.observedAt')<?
"""
def chat(db,hosts,paths,start,end):
    conn=sqlite3.connect(db.as_uri()+"?mode=ro",uri=True,timeout=.2)
    conn.execute("pragma query_only=on");conn.execute("pragma temp_store=memory")
    # Unique PK in the current-state table; never append or sum successive snapshots.
    s={h:C() for h in hosts}; sessions={h:set() for h in hosts};latest={}
    try:
        for sid,epoch,item,revision,k,tid,h,w,a,b,u,n,check,page,ts,linked in conn.execute(SQL,(start,end)):
            if h not in s or not isinstance(ts,int):continue
            if paths is not None and (w or "").split("::")[-1] not in paths:continue
            sessions[h].add((sid,epoch));q=s[h];q[k]+=1
            if k=="turn":
                if isinstance(a,int) and isinstance(b,int) and b>=a:
                    q["ms"]+=b-a;q["timed"]+=1
                q[u if u in ("report","estimate") else "no_usage"]+=1
                if u=="report" and isinstance(n,int):latest[h]=max(latest.get(h,(0,0)),(ts,n))
            else:
                q["linked_turn"]+=linked
                if check:q["check_names"]+=1;q["page_args"]+=int(bool(page))
    finally:conn.close()
    return {h:dict(sessions=len(sessions[h]),turns=q["turn"],tools=q["tool-call"],linked_turn=q["linked_turn"],checks=q["check_names"],page_args=q["page_args"],avg_turn_ms=round(q["ms"]/q["timed"]) if q["timed"] else None,report=q["report"],estimate=q["estimate"],latest_context=latest.get(h,(0,None))[1]) for h,q in s.items()}

def parser():
    p=argparse.ArgumentParser(prog="agent-fast stats",description="本机匿名计数。默认只读，启停必须指定宿主和登记项目。")
    p.add_argument("command",nargs="?",default="today",choices=["today","daily","weekly","doctor","enable","pause","clear","revoke"])
    p.add_argument("--days",type=int,help="最近 N 个本地日，含今天")
    p.add_argument("--host",choices=HOSTS)
    p.add_argument("--project")
    p.add_argument("--features",action="store_true")
    p.add_argument("--json",action="store_true")
    p.add_argument("--html",action="store_true",help="将离线报告输出到 stdout")
    return p

def run(args):
    daily=BASE/"daily"
    secure(daily,True)
    cfg=json.loads(read(daily/"policy.json"))
    require(cfg["version"]==1)
    hosts=[args.host] if args.host else HOSTS
    items=[];paths=set();missing=0
    try:
        registry={p["path"] for p in json.loads(read(H/".agent-fast-downstreams/projects.json",4194304))["projects"]}
    except (OSError,ValueError,KeyError):
        registry=set()
    for i,r in enumerate(cfg["roots"]):
        if args.project and Path(r["path"]).name!=args.project:continue
        if args.command in ("pause","clear","revoke"):
            items.append((i,r));continue
        try:
            require(r["path"] in registry)
            paths.update(roots(r));items.append((i,r))
        except (ValueError,OSError):missing+=1
    if args.project:require(len(items)==1 and missing==0)
    if args.command in ("enable","pause","clear","revoke"):
        require(args.host and args.project and len(items)==1)
        i,r=items[0]
        control(DATA/f"{args.host}-{i}",r,args.command)
        print(args.host,args.command,"完成")
        return
    now=dt.datetime.now()
    days=args.days if args.days is not None else (7 if args.command=="weekly" else 1)
    require(1<=days<=365)
    start=int((dt.datetime.combine(now.date(),dt.time())-dt.timedelta(days=days-1)).timestamp()*1000)
    end=int(now.timestamp()*1000)
    db=H/"Library/Application Support/orca/agent-session-domain.db"
    try:info=chat(db,hosts,paths if args.project else None,start,end)
    except (OSError,sqlite3.Error,ValueError):info={}
    build=Path(__file__).parent/"REVISION"
    version=build.read_text().strip()[:10] if build.exists() else "source"
    result=dict(build=version,scope="当前路径候选，历史身份未证" if args.project else "本机 Chat 全域，Fast 仅验证根",days=days,from_ms=start,to_ms=end,roots=len(items),linked=len(paths)-len(items),invalid=missing,hosts={})
    for h in hosts:
        rec=cfg[h]
        state={"context":rec["context"],"logs":rec["logs"],"active_roots":{k:sum(bool(r[k]) for _,r in items) for k in ("context","logs")}}
        if args.command=="doctor":
            refs={"context":"hook-bridge.mjs","logs":"mcp-server.mjs"} if h in HOSTS[:2] else dict.fromkeys(["context","logs"],"dsh-plugin.mjs" if h=="dsh" else "agent-fast-daily.mjs")
            for k,f in refs.items():
                try:
                    target=Path(rec["entry"][k])
                    state[k+"_match"]=target.read_bytes()==(build.parent/f).read_bytes()
                except OSError:state[k+"_match"]=None
        data=fast(cfg,h,items,start,end)
        result["hosts"][h]={"policy":state,"chat":info.get(h),"fast":data,"cross_link":None,
            "reason":("授权或事件文件异常" if data["health"]["unreadable"] else "采集关闭" if not data["on"] else "窗口内无可读事件" if not data["events"] else "仅可读完成事件")+" · "+data["status"]}
    result["limits"]=["来源 Fast v1 / Orca Chat。旧 493b97d CLI、归档 0.1.3、Docs、DSH MCP 未合入。","门禁预筛、压力降级、权限拒绝及投影后消费可能不可见。priorDrops 只含同进程下次成功时带回的丢弃。","Chat 为当前可见版本，按 observedAt 筛选；linked_turn/tools 是轮次关联覆盖。","Fast 独立计数，终端和直启无法可靠拆分，不与 Chat 相加。Fast 与 Chat 无确定键，跨层覆盖未知。","窗口占用不累计。请求 token、模型缓存、费用、减少调用与净收益均未知。","Fast 按分钟汇总。仅同槽同窗口、原检查与回取逐页配对且唯一字节齐全时显示样本差。重传照扣，末尾漏记仍可能不可见。缺页、跨窗或无基线为未知。差值可负，不代表计费。","冷门禁早退和硬杀不可见。采集开关不证明宿主已加载。"]
    if args.command=="doctor":
        if "development" in cfg and not args.project:
            try:
                dev=cfg["development"]
                count=len(roots(dev))
                result["development"]=dict(verified=True,linked=count-1,context=dev["context"],logs=dev["logs"],metrics=False)
            except (KeyError,ValueError,OSError,TypeError):
                result["development"]=dict(verified=False,metrics=False)
        result["limits"].append("启停须显式指定 --host 和 --project。enable 开始，pause 暂停，clear 暂停并清空，revoke 删除该授权和事件。")
    return result

def render(r,features=False):
    lines=[f"Agent Fast · {r['build']} · {r['days']} 天 · {r['scope']}",f"已验证主仓 {r['roots']}，关联树 {r['linked']}，失配 {r['invalid']}"]
    lines.append("观察窗口 ["+str(dt.datetime.fromtimestamp(r["from_ms"]/1000).isoformat(timespec="seconds"))+", "+str(dt.datetime.fromtimestamp(r["to_ms"]/1000).isoformat(timespec="seconds"))+")")
    for h,x in r["hosts"].items():
        f=x["fast"];c=x["chat"]
        lines.append(f"\n{h} · {x['reason']} · 采集开 {f['on']} / 关 {f['off']} · Fast {f['events']} 条")
        lines.append("Chat 不可读或版本不兼容" if c is None else "Chat 无可见样本" if not c["sessions"] else f"Chat 会话 {c['sessions']}，轮次 {c['turns']}，工具 {c['tools']}，关联 {c['linked_turn']}/{c['tools']}，检查名 {c['checks']}，回取参数 {c['page_args']}，平均轮时 {c['avg_turn_ms'] or '—'} ms，报告/估算 {c['report']}/{c['estimate']}，最近窗口 {c['latest_context'] or '—'}")
        if f["events"]:
            context=f"{f.get('generated',0)}/{f['context']}" if f.get("context") else "无可读尝试"
            lines.append(f"已记定位生成/到达 {context}，原检查 {f.get('run_checks',0)}，进程启动 {f.get('executed',0)}，失败 {f.get('failed',0)}，回取尝试 {f.get('page',0)}")
            if f.get("text_delta_bytes") is not None:
                lines.append(f"已配对样本正文差 {f['text_delta_bytes']} B，含 MCP JSON 差 {f.get('rpc_delta_bytes') if f.get('rpc_delta_bytes') is not None else '未知'} B")
        if f.get("text_delta_bytes") is None:lines.append("已配对样本正文差及协议差未知")
        if features or f['events']:
            lines.append("Fast "+json.dumps(f,ensure_ascii=False))
            lines.append("策略 "+json.dumps(x['policy'],ensure_ascii=False))
    if "development" in r:
        lines.append("独立开发范围（不计入下游） "+json.dumps(r["development"],ensure_ascii=False))
    lines.extend(r["limits"])
    return "\n".join(lines)

def page(r):
    cards=[]
    for h,x in r['hosts'].items():
        c=x['chat'] or {}
        a,b=c.get('linked_turn',0),c.get('tools',0)
        cards.append(f'<article><h2>{html.escape(h)}</h2>{html.escape(x["reason"])}<p>工具关联到轮次 {str(a)+"/"+str(b) if b else "待观测"}</p>'+ (f'<meter min="0" max="{b}" value="{a}"></meter>' if b else '')+'</article>')
    return '''<!doctype html><html lang="zh"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Agent Fast 本机观测</title><style>body{margin:5% auto;max-width:1080px;padding:18px;font:16px/1.6 system-ui;color:#183342;background:#edf3f4}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}article,pre{background:white;padding:16px;border-radius:14px}meter{width:100%}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style><h1>Agent Fast · 本机观测</h1><section>'''+''.join(cards)+'</section><pre>'+html.escape(render(r,True))+'</pre></html>'

if __name__=="__main__":
    os.umask(0o077)
    opts=parser().parse_args()
    try:
        result=run(opts)
        if result:print(page(result) if opts.html else json.dumps(result,ensure_ascii=False) if opts.json else render(result,opts.features or opts.command=="doctor"))
    except (OSError,ValueError,TypeError,KeyError,IndexError):
        sys.exit("未执行完成。请核对私有权限、登记映射、范围和开关状态；启停需要 --host 与 --project。")
