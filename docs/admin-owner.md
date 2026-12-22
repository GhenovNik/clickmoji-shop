# Administration owner (`ADMIN_OWNER_ID`)

Administration (`/admin`, its pages and server actions, and every administrator API) is open to
one account only: the account whose id equals `ADMIN_OWNER_ID`. The check is added on top of the
existing rule (`role === 'ADMIN'` and not a guest), which is unchanged. The setting never grants a
role. The owner must already be an existing, non-guest `ADMIN` account.

Administration is always shown in Russian. Visiting it does not change the shopper's language
cookie (`NEXT_LOCALE`). The language switcher is hidden in administration.

## Fail closed

If `ADMIN_OWNER_ID` is missing, empty or only whitespace, nobody enters administration. If it
names an account that does not exist, is not an `ADMIN` or is a guest, nobody enters either.
There is no fallback that lets every administrator in.

| Visitor                                               | `/admin` page                                         | `/admin/*` pages     | Administrator API  |
| ----------------------------------------------------- | ----------------------------------------------------- | -------------------- | ------------------ |
| Owner (non-guest `ADMIN`, id equals `ADMIN_OWNER_ID`) | Dashboard                                             | Open                 | Allowed            |
| Other non-guest `ADMIN`, or `ADMIN_OWNER_ID` not set  | Refusal page with the reason and the visitor's own id | Redirect to `/admin` | `403` with `code`  |
| Guest, regular account                                | Redirect to `/`                                       | Redirect to `/`      | `401 unauthorized` |
| Signed out                                            | Redirect to `/login`                                  | Redirect to `/login` | `401 unauthorized` |

API refusal codes for an administrator who is not the owner:

- `ADMIN_OWNER_NOT_CONFIGURED`: the variable is missing, empty or whitespace.
- `ADMIN_OWNER_MISMATCH`: the variable names another account.

The refusal page and the API never show the configured owner id, and they do not say whether
another account with that id exists or which role it has.

## Find the owner account id

Use one of these while signed in as the intended owner (an existing non-guest administrator):

- Open `/admin`. Before the variable is set, the refusal page shows "Id вашего аккаунта" (your
  account id).
- Open `/api/account` in the same browser and read `user.id` from the JSON response.

An operator with read access to the database can also read the id from the `users` table
(`role = 'ADMIN'` and `"isGuest" = false`). Do not change rows to make an account the owner.

## Set the variable

Locally, add the id to `.env` (see `.env.example`) and restart `npm run dev`:

```env
ADMIN_OWNER_ID="the-owner-account-id"
```

In Vercel, add `ADMIN_OWNER_ID` in the project settings under Environment Variables, for every
environment that serves `/admin` (Production, and Preview if previews are used for
administration). Set it before deploying the version that introduces this check: a deployment
without it keeps administration closed until the variable is set and the project is redeployed.
Environment variable changes apply only to new deployments.

The browser test server sets `ADMIN_OWNER_ID` to the synthetic fixture administrator in
`playwright.config.ts`. That value exists only in the local test database.

## Recover access

1. Sign in as the owner account and open `/admin`. The refusal page names the reason and shows
   your own account id.
2. Set `ADMIN_OWNER_ID` to that id (locally in `.env`, or in Vercel for each environment that
   serves `/admin`). Leading and trailing spaces are ignored; the id is otherwise matched exactly.
3. Redeploy (Vercel) or restart the server (local).

No database change is needed when the account is still a non-guest administrator.

If the owner account was deleted, was demoted to a regular account, or is a guest, changing the
variable alone does not restore access: `ADMIN_OWNER_ID` never grants a role. Set it to another
existing non-guest administrator, or restore the administrator role through the normal account
procedures first. This setting adds no role promotion.
