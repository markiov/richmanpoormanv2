RENDER DEPLOY (SAFE PROGRESS)

Goal: Never lose accounts/stats on updates.

1) Add a Persistent Disk in Render:
   - Mount path: /var/data

2) Set environment variables in Render:
   - DB_DIR=/var/data
   - SESSION_SECRET=<random-long-string>
   - NODE_ENV=production

3) Deploy normally (Git push). Your database will live at:
   /var/data/database.db
and will NOT be overwritten by code updates.

Local dev:
- Use DB_DIR=./data (see .env.example)
- You can delete ./data/database.db anytime for a clean test environment.
