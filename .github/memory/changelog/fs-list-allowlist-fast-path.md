---
name: fs-list-allowlist-fast-path
description: 2026-12-24, directory listings stopped resolving every child path - a lstat-based fast path keeps symlink and Windows-junction escapes filtered while cutting recursive listing roughly in half
metadata:
  type: topic
---

# Do not resolve every child: an allowlist fast path for directory listings (2026-12-24)

Reported as: **"文件夹选择的功能变卡了很多"**.

## What was slow

The picker modal itself was not the cost: opening it on 225 directories took 18-32 ms in the browser, and
`/api/fs/pick` only lists directory names. Entering a folder, using the picker, toggling **include subdirectories**
and opening the breadcrumb's sibling list all depend on `/api/fs/list` instead. That endpoint builds folder
cards with counts and previews, or enumerates every recursive image.

Measured on the real local root (225 subdirectories, 1,863 images), five in-process runs of
`list_directory` each:

| `/api/fs/list` | before, median | after, median |
|---|---:|---:|
| non-recursive | 100.0 ms | **56.9 ms** |
| recursive | 692.7 ms | **341.5 ms** |

Before the fix, the same root in headless Chrome took about **0.92 s** from ticking the recursive box to
painted tiles; the breadcrumb's sibling menu took about **105 ms**, almost all of it waiting for `/api/fs/list`.
The picker modal was quick by comparison.

## Cause

`api/fs.py`'s `list_directory` called `_under_roots(child)` for every subdirectory and every listed image.
`_under_roots` goes through `paths.resolve_under_roots`, which does `Path.resolve()` before checking the
allowlist. A profile of the recursive listing showed 2,085 `_under_roots` calls costing 0.59 s cumulatively
(0.46 s in `Path.resolve`) out of about 0.83 s total. On Windows every one of those calls ends at the
filesystem (`_getfinalpathname`) even though most entries are ordinary files under a directory that was
already resolved and allowed.

The allowlist still has to stop a symbolic link or Windows junction from exposing something outside the
roots - a visible entry must also be clickable (its thumbnail call is allowlist-gated). But re-resolving a
plain child of an already-validated directory adds no safety.

## The change

1. **`_entry_under_roots` - one lstat for the common case.** It takes `os.lstat(entry)`; if the entry is
   neither a symlink (`stat.S_ISLNK`) nor a Windows reparse point (`FILE_ATTRIBUTE_REPARSE_POINT`), it is a
   normal child and is allowed. Only a link-like entry still goes through the existing `_under_roots` /
   `Path.resolve` check. `os.path.islink()` alone is not enough on Windows: it is false for a junction.
   The subdirectory loop now uses this helper.
2. **Recursive listings check each ancestor once.** `os.walk` follows a Windows junction into an outside
   directory, where the image file itself looks perfectly normal. `list_directory` therefore collects the
   parent directories of the candidate images, sorts them shallowest first, and computes
   `allowed_dirs[d] = allowed_dirs.get(d.parent, False) and _entry_under_roots(d)` once per directory.
   Images under a denied ancestor are dropped; surviving images get the same file-level lstat check, so a
   file symlink that escapes is still hidden. A junction that stays inside the allowlist is still listed.
3. **No caching and no new endpoint.** Response shape, order, counts and the nine-image preview semantics
   stay as they were. The check is taken from the live filesystem on every request, so it cannot go stale.

## Criteria and falsification

Three tests in `test/test_fs_api.py`:

- `test_fs_list_hides_directory_links_that_escape_the_allowlist` puts an escaping junction at the root and
  another inside a post directory, then checks both the one-level `dirs` list and the recursive `images`.
- `test_fs_list_keeps_directory_links_that_stay_inside_the_allowlist` pins that an internal alias is kept.
- `test_fs_list_hides_file_symlinks_that_escape_the_allowlist` covers a file symlink; it is skipped on this
  Windows account because creating symlinks needs a privilege it does not have. The junction tests really
  run (via `cmd /c mklink /J`).

Result: `test/test_fs_api.py` 28 passed, 1 skipped. Both new guards were falsified and then restored
byte-identically (sha256 checked): making `_entry_under_roots` unconditionally take the old expensive path
is the baseline; bypassing its condition (returning True for a junction) turned the escape test red with an
extra `escape` directory; removing only the recursive `allowed_dirs` filter leaked `secret.jpeg` twice into
`images`. The fix is therefore doing the work, not merely passing beside an existing filter.

## What this does not make fast

The recursive listing still has to enumerate the tree, stat each image and its caption, and sort the
result - about 340 ms for this root, down from about 690 ms, not zero. The frontend gallery's loading
window is separate ([gallery-loading-window](gallery-loading-window.md)); no contract or response format
changed.
