# Turning on cloud saves

Until this is done the game works as before, with accounts and share links
hidden. Save files work either way. It takes about ten minutes.

1. Make a free account and project at [supabase.com](https://supabase.com).
   Keep the database password somewhere safe. The game never needs it.
2. In the project, open **SQL Editor**, paste all of [schema.sql](schema.sql) and
   run it.
3. Open **Authentication**, then the **Email** provider. Leave it on, turn
   **Confirm email** off, and set the minimum password length to 8.
   Supabase's built-in email only reaches members of your own project team, so
   with confirmation on nobody else could finish signing up.
4. Under **Authentication**, **URL Configuration**, set the Site URL to
   `https://andqiu1.github.io/Predation_Simulator/`.
5. Open the project's **API keys**. Copy the project URL and the **publishable**
   key into `js/config.js`. Both are safe to make public. Never use a key that
   starts with `sb_secret_` or is called `service_role`: the game refuses them.
6. Run `node cloud/check.js`. It makes two test accounts and has one attack the
   other. Only publish if it ends with "All good".
7. Commit and push `js/config.js` to `main`. GitHub Pages updates by itself.

## Good to know

- **Forgotten passwords.** There is no reset by email unless you set up your own
  mail sender in Supabase.
- **Emails are not verified**, so someone could sign up with an address that
  isn't theirs. They can't reach anyone else's worlds that way.
- **Free plan limits** when this was written: 1 GB of files and 5 GB of downloads
  a month. A busy world is about 3 MB, so roughly 300 worlds in all. Each account
  may keep 25 worlds and 25 share links.
- **You hold other people's data**: their emails and worlds. You can delete an
  account in Supabase under Authentication, Users. Delete its files first, under
  Storage, in the folder named after its user ID.
- If you stop using the project, Supabase may pause it. Worlds in people's
  browsers keep working, and you can restart it from the dashboard.
