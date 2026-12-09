---
name: aumeet-deploy
description: Use when the user says "deploy", "ship it", "push to production", asks to roll back AuMeet, or asks to change settings in the production .env files on the EC2 host – or when production looks down, Maaya does not join meetings, or a deploy refuses to run.
---

# Deploying and running AuMeet in production

Production is one arm64 EC2 host (1.8 GB RAM) running Docker Compose: `ssh -i ~/.ssh/aumeet.pem ubuntu@32.236.23.162`,
repo at `~/aumeet`, site https://aumeet.duckdns.org. Services: `server`, `worker`, `web`, `agent` (Maaya in AuMeet
meetings), `redis`, `redis-cache`, plus `caddy` (profile `https`) and `maaya` (Maaya in Zoom calls, profile `zoom`).
Every compose command on the host names both profiles: `docker compose --profile https --profile zoom …`
(below: `dc`; start each ssh command with `cd ~/aumeet && dc() { docker compose --profile https --profile zoom "$@"; };`).
`deploy/deploy.sh` checks out and builds **`origin/main`** (or a commit you name).

## 1. Approval – the gate

Only the user's explicit **"deploy"** for *this* change opens it. "Ship it", "looks good", "push it", an approval of an
earlier change, or a deadline are not approval: finish and test, then ask "Deploy now?" and say what would go out.

- Covered by approval: pushing `main` (the host deploys `origin/main`), every command in sections 3–4, retrying the
  same deploy after it was refused.
- A production `.env` change the user asked for is its own approval – for the edit, and, when they want it live now,
  for recreating the affected containers *if no meeting is live* (section 6). With a meeting live: edit, report, ask.
- The automatic rollback `deploy.sh` does when its checks fail is part of the approved deploy. A rollback by hand
  (section 5) needs its own approval, as do any other restart, pausing the schedule (section 7) and installing the
  monitoring cron (section 9).
- Never: `git push --force` to `main`, dropping `--idle-only`, printing a key.
- Free (no approval): read-only checks on the host (`ps`, `logs`, `grep -c`, `live-rooms.js`), pushing a feature
  branch, opening a pull request.

## 2. Before asking (read-only)

| Check | How | Why |
|---|---|---|
| What ships | `git fetch -q origin && git log --oneline origin/main..main` and `git log --oneline main..<branch>` | every unpushed commit on `main` goes out too – list them all for the user |
| Tests | agent `npx vitest run`; server: the touched test files, not the full suite (20–30 min); web `npx ng build` | report failures before asking |
| On/off hours | `TZ=Asia/Kolkata date` | **off Mon–Fri 01:00–19:00 IST; on Mon–Fri 19:00–01:00 and all Saturday and Sunday** (`deploy/schedule.sh`, cron every 10 min). When off, Caddy shows "The Server is currently down". A demo in that window needs section 7 – tell the user |
| Live meetings | the deploy checks this itself (`--idle-only`) | `docker ps` doesn't show meetings |

## 3. Deploy (after "deploy")

1. Bring the work onto `main`: `git checkout main && git merge --ff-only <branch>`, then `git push origin main`.
   If the fast-forward fails, `main` moved: stop and report – a merge commit or conflict resolution needs review and
   the affected tests again before it ships.
2. Run on the host in the foreground (detached `nohup`/`setsid` runs have been blocked). The build takes several
   minutes, so give the Bash call `timeout: 600000` or `run_in_background: true`:

```bash
ssh -i ~/.ssh/aumeet.pem ubuntu@32.236.23.162 'cd ~/aumeet && L=~/deploy-$(date +%Y%m%d-%H%M).log; (COMPOSE_PROFILES=https,zoom bash deploy/deploy.sh --idle-only > $L 2>&1; echo EXIT=$? >> $L); tail -25 $L'
```

   - Without `COMPOSE_PROFILES=https,zoom` the Zoom bot and Caddy are not updated.
   - Always `--idle-only`: the host can't run the old and new agent side by side.
   - Legacy Docker builder (no BuildKit) – don't set `DOCKER_BUILDKIT=1`.
   - During off hours the deploy starts every service; the schedule stops them within 10 minutes if no meeting is
     live. Expected.

### When deploy.sh stops

| Output | Meaning | Do |
|---|---|---|
| `meetings are running – nothing was changed` | someone is in a meeting | report; rerun the same command when the user says (approval still holds) |
| `LiveKit could not be asked – nothing was changed` | the live-meeting check failed | report; nothing changed; retry later – never drop `--idle-only` |
| `set INTERNAL_API_SECRET …` / `… differs between server/.env and agent/.env` | the shared secret is missing or different | nothing changed; report – fixing it is an `.env` change (section 6) |
| build error (`compose build` failed) | an image did not build | nothing changed (the old containers run); fix the code locally, push, deploy again |
| `no space left on device` | the disk is full | report `df -h /` and `docker system df`; pruning (`docker builder prune -f --keep-storage 2gb`, `docker image prune -f`) needs the user's OK |
| `<sha> failed its checks – rolling back to <sha> …` then `rolled back to <sha>: healthy` | the new version failed `deploy/verify.sh` (the `FAIL <service>: …` lines say which); the previous version is live again | tell the user which check failed and that the bad commit is still on `origin/main` (the next deploy would bring it back); look at `dc logs --since 15m <service>`, fix locally |
| `the rollback to <sha> also failed` | neither version passes the checks – production may be down | read-only checks (section 8), report; any further change needs the user |
| `health check failed – roll back with: …` | checks failed and no automatic rollback (same version redeployed, or `DEPLOY_AUTO_ROLLBACK=0`) | collect `dc logs --since 10m server`, tell the user, recommend the rollback in section 5 |

## 4. After

```bash
ssh -i ~/.ssh/aumeet.pem ubuntu@32.236.23.162 'cd ~/aumeet && dc() { docker compose --profile https --profile zoom "$@"; }; dc ps --format "{{.Service}} {{.Status}}"; COMPOSE_PROFILES=https,zoom bash deploy/verify.sh 60; dc logs --since 15m agent | grep -m1 "registered worker"; dc logs --since 15m maaya | grep -m1 "Maaya Zoom bot ready"'
```

Healthy = `deploy.sh` printed `healthy: <sha>` and `EXIT=0`, `verify.sh` printed `ok` for api, agent, worker and
maaya, the agent logged `registered worker`, and the Zoom bot logged `Maaya Zoom bot ready`.
`deploy/verify.sh` only reads; run it any time. `/api/ai/*` and most routes need a signed-in session – not
health checks. Tell the user the short sha + subject now live, and that a test meeting shows whether Maaya joins
and speaks.

## 5. Rollback (own approval)

`deploy.sh` saved the previous commit in `deploy/.previous`:

```bash
ssh -i ~/.ssh/aumeet.pem ubuntu@32.236.23.162 'cd ~/aumeet && COMPOSE_PROFILES=https,zoom bash deploy/deploy.sh --idle-only $(cat deploy/.previous)'
```

Not `git checkout` on the host. `origin/main` still holds the new code: say so, so the next deploy doesn't bring it
back unnoticed.

## 6. Production .env changes

`~/aumeet/server/.env` (server, worker) and `~/aumeet/agent/.env` (agent **and** maaya) are separate; AI keys and
`INTERNAL_API_SECRET` must match in both. On the host:

1. Back up each file: `cp agent/.env agent/.env.bak-before-<what>-$(date +%Y%m%d%H%M) && chmod 600 agent/.env.bak-*`.
2. Set a value without printing it or putting it on a command line: send it on stdin, replace the line or add it
   when missing, in both files (example: a new Groq key):

```bash
printf '%s\n' "$NEW_KEY" | ssh -i ~/.ssh/aumeet.pem ubuntu@32.236.23.162 'cd ~/aumeet && IFS= read -r V && T=$(date +%Y%m%d%H%M) && for f in server/.env agent/.env; do cp $f $f.bak-before-groqkey-$T && chmod 600 $f.bak-* && V="$V" awk -v k=GROQ_API_KEY '"'"'BEGIN{v=ENVIRON["V"]} $0 ~ "^"k"=" {print k"="v; s=1; next} {print} END{if(!s) print k"="v}'"'"' $f > $f.new && chmod 600 $f.new && mv $f.new $f && grep -c "^GROQ_API_KEY=" $f; done'
```

   Each file must print `1`. Before recreating, check that the provider accepts the key (prints only the HTTP
   status; 200 = good, 401 = wrong key → restore the backups):
   `ssh … 'cd ~/aumeet && K=$(grep "^GROQ_API_KEY=" agent/.env | cut -d= -f2-); curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer $K" https://api.groq.com/openai/v1/models'`
3. Changes apply only when containers are recreated – at the next deploy, or now (when the user wants it live now).
   Recreating `agent`/`maaya` ends a live meeting, so first `docker compose exec -T server node dist/scripts/live-rooms.js` (exit 0 = none live,
   10 = live, 2 = could not ask; only 0 means go), then:
   `dc up -d --no-deps --force-recreate server worker agent maaya`, then the checks in section 4.
4. Undo: copy the backup back and recreate the same way.

## 7. Production up outside its hours (demo, testing – own approval)

The schedule stops the app within 10 minutes of any start in off hours. Say it must be switched back afterwards.

```bash
ssh -i ~/.ssh/aumeet.pem ubuntu@32.236.23.162 'crontab -l > ~/crontab.bak && crontab -l | sed "s|^\(.*aumeet-schedule.sh\)|#\1|" | crontab - && cd ~/aumeet && docker compose --profile https --profile zoom start'
# afterwards – re-enable only the schedule line (other crontab edits made meanwhile stay); it stops the app at its
# next run if no meeting is live:
ssh -i ~/.ssh/aumeet.pem ubuntu@32.236.23.162 'crontab -l | sed "s|^#\(.*aumeet-schedule.sh\)|\1|" | crontab - && crontab -l | grep aumeet-schedule'
```

## 8. Production looks down / Maaya doesn't join (read-only first)

Work down the table; report what you found before changing anything.

| Symptom | Check (on the host) | Usual cause → action |
|---|---|---|
| Site shows "The Server is currently down" | `TZ=Asia/Kolkata date`; `tail -5 ~/aumeet-schedule.log` | off hours (Mon–Fri 01–19 IST) → expected; section 7 if needed now |
| Site errors / doesn't load | `dc ps`; `curl -fsS http://localhost:8080/api/health`; `dc logs --since 30m server \| tail -50` | container stopped or restarting → report logs; a start/restart needs approval |
| Maaya never joins an AuMeet meeting | `dc logs --since 30m agent \| grep -E "registered worker\|error" \| tail`; `dc logs --since 30m server \| grep "AI dispatched"` | agent not registered → its logs show why (keys, LiveKit); no dispatch line → server side |
| Agent keeps restarting | `docker inspect -f '{{.State.OOMKilled}} {{.RestartCount}}' $(dc ps -q agent)`; `free -m` | out of memory on the 1.8 GB host → report numbers; don't resize without the user |
| Speech stutters / memory alerts (`The server is short of memory`) | `bash deploy/monitor.sh report 1` (if installed, section 9); `free -m`; `cat /proc/pressure/memory` | a recap or a second meeting beside a live one → report the peaks; limits/reservations are tuned in `docker-compose.yml` from these numbers |
| Maaya doesn't join a Zoom call | `dc logs --since 30m maaya \| grep -E "ready\|joining\|could not ask"` | no "ready" → bot not up; "could not ask AuMeet" → server/secret; stuck at connecting → Zoom SDK/runtime (needs SDK 7.2.1+, Ubuntu 22.04 base) |
| Maaya joins but is slow / silent | `dc logs --since 2h agent \| grep -ciE "429\|overload\|rate limit"` and the same with `-iE` (no `c`) `\| tail` | Gemini overload or Groq free-tier 429s (fallback works but slower) → report counts; a paid Groq plan or other model is the user's call |

## 9. Resource record (`deploy/monitor.sh`)

Once a minute: memory and CPU per service, the host's available memory, swap and memory pressure, in
`~/aumeet-metrics/<day>.tsv` (14 days; reads only `docker stats` and `/proc`). Installing the cron needs the user's OK:

```bash
ssh -i ~/.ssh/aumeet.pem ubuntu@32.236.23.162 'crontab -l > ~/crontab.bak && (crontab -l; echo "* * * * * bash \$HOME/aumeet/deploy/monitor.sh sample") | crontab - && crontab -l | grep monitor'
```

Report (read-only, free): `ssh … 'cd ~/aumeet && bash deploy/monitor.sh report 1'` – peak and average memory per
service, lowest available memory, most swap. The script must exist on the host (it arrives with the deploy).

## Common mistakes

| Mistake | Instead |
|---|---|
| Deploying on "ship it" or on an earlier approval | ask "Deploy now?" and wait for "deploy" |
| `bash deploy/deploy.sh` without `COMPOSE_PROFILES=https,zoom` | always both profiles |
| Drain deploy (no `--idle-only`) | the host runs out of memory; always `--idle-only` |
| Pushing only the feature branch and deploying | the host builds `origin/main`; merge and push `main` |
| Ending the Bash call at the 2-minute default during the build | `timeout: 600000` or `run_in_background: true` |
| Recreating containers for an `.env` change during a meeting | `live-rooms.js` first; only exit 0 means go |
| Forgetting `maaya` when `agent/.env` changes | recreate `agent` and `maaya` together |
| Reading "server is currently down" as an outage | check the on/off hours first |
| Rolling back with `git checkout` on the host | `deploy.sh $(cat deploy/.previous)` |
