# Purging an organization's data

Uninstalling Spreadsheets keeps an organization's data. `purge.sql` adds the operation that deletes it, for the platform's purge
of retained data: the Registry's request and confirmation, and the platform's data-owner worker, as its
`components/deploy/data-owner/README.md` describes them. Without this file Spreadsheets has no operation that may be used for a
receipt.

1. Apply `purge.sql` once to the database of Spreadsheets, as its migration role.
2. Give a separate maintenance login `CONNECT` on the database, `USAGE` on the schema `fp_retained` and `EXECUTE` on
   `fp_retained.purge(text,text,text,text)`, and no table privileges. The runtime role gets nothing in this schema.
3. The data owner adds the organization's scope to `fp_retained.spreadsheets_scope`, and binds the scope and the key for receipts
   in the Registry. A scope that is `held` is not purged.
4. After the uninstall, prepare and confirm the purge in the Registry. The data owner checks the plan and adds its hash, the
   organization and the scope to `fp_retained.spreadsheets_purge_grant`.
5. Run the platform's `components/deploy/data-owner/purge.sh` with the maintenance login, and submit its receipt.
   If signing fails, run it again: the operation answers a completed plan without deleting anything. A later installation
   gets a new scope, which an old plan cannot delete.

The operation deletes everything or nothing: workbooks, their versions, comments and shares, files on their way from and to other
applications, the settings of the organization and its members, and Spreadsheets' own audit records of the organization. It stops
when:

- the organization is empty. That is the server's own level in the settings;
- another transaction is writing to the tables of Spreadsheets;
- the database has a table that `purge.sql` does not name, or misses one that it names. A migration that adds a table must
  add it to one of the lists in `purge.sql`; `tests/purge.sh` fails until it does. An installation that applied an earlier
  `purge.sql` applies only the function of the new one, from `CREATE OR REPLACE FUNCTION` to `$$;`. The rights given in
  step 2 stay.

It keeps the rows of the whole installation: the server's settings and the key of the drafts in the browsers (`draft_key`).

It does not delete backups, the platform's audit records, copies that members sent to other applications, or drafts in the
members' browsers.

**Provisional, for the owner to decide:**

- The application's own audit records of the organization are deleted with the rest. Some may not have reached the platform's
  audit before the uninstall, and nothing can deliver them later. The operation then prints a warning with their number.
- The stored answers to an administrator's changes of the server's settings are deleted too, because they name the
  administrator. The settings themselves stay.
