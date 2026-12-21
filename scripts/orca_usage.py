"""Read existing Orca Chat journal counters. No prompts, output or writes."""
import argparse
from collections import Counter
import datetime
import json
from pathlib import Path
import sqlite3
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--hours", type=float, default=24)
parser.add_argument("--host", choices=["codex","antigravity","pi","dsh"])
parser.add_argument("--project", help="exact main checkout name, including its Orca worktrees")
args = parser.parse_args()
home = Path.home()
policy = json.loads((home/".local/share/agent-fast/daily/policy.json").read_bytes())
hosts = [args.host] if args.host else ["codex","antigravity","pi","dsh"]
roots = [Path(r["path"]) for r in policy["roots"] if Path(r["path"]).name == args.project]
if args.project and len(roots) != 1:
    parser.error("unknown or ambiguous registered project")
if not 0 < args.hours <= 8760:
    parser.error("hours must be positive and <= 8760")
start = int((time.time()-3600*args.hours)*1000)
db = home/"Library/Application Support/orca/agent-session-domain.db"
conn = sqlite3.connect(db.as_uri()+"?mode=ro", uri=True, timeout=1)
conn.execute("pragma query_only=on")
conn.execute("pragma temp_store=memory")
print("Orca Chat since",datetime.datetime.fromtimestamp(start/1000).isoformat(timespec="seconds"),
      "project",args.project or "all")
query = """
SELECT session_id,json_extract(record_json,'$.provider'),
 json_extract(record_json,'$.location.workspaceId'),kind,
 json_extract(payload_json,'$.body.startedAt'),json_extract(payload_json,'$.body.completedAt'),
 json_extract(payload_json,'$.body.contextUsage.used.kind'),
 json_extract(payload_json,'$.body.contextUsage.used.usedTokens'),
 json_extract(payload_json,'$.body.name'),json_type(payload_json,'$.body.input.replay'),
 json_extract(payload_json,'$.observedAt')
FROM journal_items JOIN agent_session_records USING(session_id)
WHERE hidden=0 AND kind IN ('turn','tool-call') AND json_extract(payload_json,'$.observedAt')>=?
"""
stats = {h:Counter() for h in hosts}
sessions = {h:set() for h in hosts}
latest = {}
for sid,h,workspace,k,a,b,usage,tokens,name,replay,ts in conn.execute(query,(start,)):
    if h not in stats or not isinstance(ts,int) or ts<start:
        continue
    if roots:
        path = Path((workspace or "").split("::")[-1])
        if path != roots[0] and path.parent != home/"orca/workspaces"/roots[0].name:
            continue
    sessions[h].add(sid)
    s = stats[h]
    if k == "turn":
        s["turns"] += 1
        if isinstance(a,int) and isinstance(b,int) and b>=a:
            s["duration_ms"] += b-a
            s["timed"] += 1
        if usage in ("report","estimate"):
            s[usage] += 1
        if usage == "report" and isinstance(tokens,int):
            latest[h] = max(latest.get(h,(0,0)),(ts,tokens))
    else:
        s["tools"] += 1
        if name in ("agent-fast/run_checks","mcp_agent-fast_fast_run_checks",
                    "mcp__agent_fast__run_checks","run_checks","mcp_agy-fast_fast_run_checks"):
            s["checks"] += 1
            s["replay_requests"] += int(replay=="text")
for h,s in stats.items():
    flags=policy.get(h,{})
    print(h,"context/logs",int(flags.get("context",False)),int(flags.get("logs",False)),
          "sessions",len(sessions[h]),"turns",s["turns"],"tools",s["tools"],
          "checks",s["checks"],"replay_requests",s["replay_requests"],
          "avg_turn_ms",round(s["duration_ms"]/s["timed"]) if s["timed"] else "-",
          "report/estimate",s["report"],s["estimate"],
          "latest_reported_context",latest.get(h,(0,"-"))[1])
