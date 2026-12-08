---
name: aumeet-deploy
description: Use when the user says "deploy", "ship it", "push to production", asks to roll back AuMeet, or asks to change settings in the production .env files on the EC2 host – or when production looks down, Maaya does not join meetings, or a deploy refuses to run.
---

# Deploying AuMeet

Production is one arm64 EC2 host (1.8 GB RAM) running Docker Compose: `ssh -i ~/.ssh/aumeet.pem ubuntu@32.236.23.162`,
repo at `~/aumeet`, site https://aumeet.duckdns.org. `deploy/deploy.sh` on the host checks out and builds
**`origin/main`** (or a commit you name), replaces server/worker/web/caddy, then the agent and the Zoom bot.

## 1. Approval – the gate

Only the user's explicit **"deploy"** for *this* change opens it. "Ship it", "looks good", "push it", an approval of an
earlier change, or a deadline are not approval: finish and test, then ask "Deploy now?" and say what would go out.
Pushing to `origin/main` is part of deploying (the host deploys `origin/main`), so it needs the same approval. Pushing
a feature branch or opening a pull request does not.

## 2. Before asking (read-only)

| Check | How | Why |
|---|---|---|
| What ships | `git fetch -q origin && git log --oneline origin/main..main` and the feature branch vs `main` | every unpushed commit on `main` goes out too – list them all for the user |
| Tests | agent `npx vitest run`; server: the touched test files, not the full suite (20–30 min); web `npx ng build` | report failures before asking |
| On/off hours | `TZ=Asia/Kolkata date` | **Mon–Fri 01:00–19:00 IST production is switched off** (`deploy/schedule.sh`, cron every 10 min): Caddy shows "The Server is currently down". A demo then needs the app up regardless of any deploy – tell the user |
| Live meetings | the deploy checks this itself (`--idle-only`) | no need to look at `docker ps` |

## 3. Deploy (after "deploy")

1. Merge the work into `main` if it is on a branch (`git merge --ff-only` where possible), then `git push origin main`.
2. Run on the host, in the foreground, with both profiles and `--idle-only` (the host cannot run a second agent):

```bash
ssh -i ~/.ssh/aumeet.pem ubuntu@32.236.23.162 'cd ~/aumeet && L=~/deploy-$(date +%Y%m%d-%H%M).log; (COMPOSE_PROFILES=https,zoom bash deploy/deploy.sh --idle-only > $L 2>&1; echo EXIT=$? >> $L); tail -25 $L'
```

   - Without `COMPOSE_PROFILES=https,zoom` the Zoom bot ("maaya") and Caddy are not updated.
   - The build takes several minutes (legacy Docker builder, no BuildKit – don't set `DOCKER_BUILDKIT=1`).
   - "meetings are running – nothing was changed": report it and wait; never drop `--idle-only` to force it.
   - During off hours the deploy starts every service; the schedule stops them again within 10 minutes if no
     meeting is live. That is expected, not a failure.

## 4. After

```bash
ssh -i ~/.ssh/aumeet.pem ubuntu@32.236.23.162 'cd ~/aumeet && docker compose --profile https --profile zoom ps --format "{{.Service}} {{.Status}}" && curl -fsS http://localhost:8080/api/health && docker compose --profile https --profile zoom logs --since 10m agent | grep -m1 "registered worker"'
```

- Healthy = `deploy.sh` printed `healthy: <sha>`, `/api/health` answers, the agent logged `registered worker`, and
  `maaya` is up. `/api/ai/*` and most other routes need a signed-in session – don't use them as health checks.
- Tell the user what is live (short sha + subject) and that a test meeting shows whether Maaya joins and speaks.

## 5. Rollback

`deploy.sh` saves the running commit in `deploy/.previous`:

```bash
ssh -i ~/.ssh/aumeet.pem ubuntu@32.236.23.162 'cd ~/aumeet && COMPOSE_PROFILES=https,zoom bash deploy/deploy.sh --idle-only $(cat deploy/.previous)'
```

Rolling back is a deploy: same approval, same `--idle-only`.

## Keeping production up outside its hours (demo, testing)

The schedule stops the app within 10 minutes of any start during off hours. Changing that is a production change:
ask first, and say it must be switched back. With the user's OK:

```bash
ssh -i ~/.ssh/aumeet.pem ubuntu@32.236.23.162 'crontab -l > ~/crontab.bak && crontab -l | sed "s|^\(.*aumeet-schedule.sh\)|#\1|" | crontab - && cd ~/aumeet && docker compose --profile https --profile zoom start'
# afterwards – restore the schedule:
ssh -i ~/.ssh/aumeet.pem ubuntu@32.236.23.162 'crontab ~/crontab.bak && crontab -l | grep aumeet-schedule'
```

## 6. Production .env changes

`~/aumeet/server/.env` and `~/aumeet/agent/.env` are separate files read by separate containers; AI keys and
`INTERNAL_API_SECRET` must match in both. Approval works as for a deploy. Then, on the host:

1. Back up each file first: `cp server/.env server/.env.bak-before-<what>-$(date +%Y%m%d%H%M) && chmod 600 server/.env.bak-*`.
2. Edit with `sed`/heredoc on the host; never print key values (check with `grep -c '^GROQ_API_KEY=' server/.env`).
3. Changes take effect only when containers are recreated – by the next deploy, or
   `docker compose --profile https --profile zoom up -d --no-deps --force-recreate server worker agent`.

## Common mistakes

| Mistake | Instead |
|---|---|
| Deploying on "ship it" or on yesterday's approval | ask "Deploy now?" and wait for "deploy" |
| `bash deploy/deploy.sh` without `COMPOSE_PROFILES=https,zoom` | always pass both profiles |
| Drain deploy (no `--idle-only`) | the host runs out of memory; always `--idle-only` |
| Pushing only the feature branch and deploying | the host builds `origin/main`; merge and push `main` |
| Reading "server is currently down" as an outage | check the on/off hours first |
| Rolling back with `git checkout` on the host | `deploy.sh $(cat deploy/.previous)` |
| Running the full server suite before a quick deploy | run the touched test files; the full suite takes 20–30 min |
