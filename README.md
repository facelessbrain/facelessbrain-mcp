# @facelessbrain/mcp

Local stdio MCP bridge for FacelessBrain.

Connects Claude Desktop, Codex, Cursor, and Antigravity to your FacelessBrain account over your personal API key (`fl_live_...`), and streams local image, video, and audio files directly through short-lived single-use upload tickets (`upload_asset` with `file_path`).

**You only need this bridge to upload files from your own computer.** For everything else, connect your AI app straight to `https://facelessbrain.com/api/mcp` with OAuth (Claude Desktop: Settings → Connectors → Add custom connector). OAuth keeps no API key in a file on your computer.

## Safety

- The only official package is **`@facelessbrain/mcp`** (with the `@`). Never install a similarly named package.
- Always run a **fixed version**, for example `@facelessbrain/mcp@1.0.3`, so a new version never runs on your computer without you choosing it.
- Keep your API key out of the AI app's config file: save it in a file only you can read and point `FACELESS_API_KEY_FILE` at it (`chmod 600` on macOS/Linux; the bridge refuses a file other users can read). Give the key low limits in **Settings → Connected AI Apps**, set an expiry, and revoke it there at once if your computer may be compromised.
- Old versions keep working. If a version ever has to be stopped, its tool calls answer with one plain "please update" message naming the version to use.
- The bridge talks only to `https://` (plain `http://` only to localhost for development).

## Environment variables

- `FACELESS_API_KEY_FILE` (recommended): absolute path to a file that holds only your FacelessBrain API key (from **Dashboard → Settings → Connected AI Apps**). The file must not be readable by other users and may not be a symlink.
- `FACELESS_API_KEY`: the key itself, if you do not use a key file. One of the two is required; when both are set, the key file is used.
- `FACELESS_MCP_URL`: FacelessBrain server origin (defaults to `https://facelessbrain.com`). Must be `https://` (plain `http://` only for localhost development) and the exact server address: the bridge never follows a redirect, so your key, upload tickets and files cannot be sent on to another server.
- `FACELESS_MCP_ALLOWED_DIRS` (optional): extra folders the bridge may read local media from, **added** to the default `~/Pictures`, `~/Movies`, `~/Videos`, `~/Music`. Use absolute paths or `~/…`, separated by `:` (macOS/Linux) or `;` (Windows), for example `~/Desktop:/Volumes/Work/Media`. `~/Desktop` is off by default because macOS saves screenshots there (OTP codes, bank pages, ID cards); `~/Downloads` is off by default because any web page can drop files there. Add either one here only if you want it.

## What the bridge will read

Only image, video and audio files (by extension) inside the allowed folders (the default ones plus any you add). Hidden files and folders (for example `~/.ssh`) are never read, symlinks are resolved before the check, the file is opened once and must still be the checked file when it is read (a file or folder swapped in between is refused), and a refused path gets the same message as a missing one, so an AI cannot probe which files exist.

## Save your API key in a file (once per computer)

macOS / Linux (zsh or bash). The key is not shown, not saved in shell history, and never typed into a command:

```sh
printf 'FacelessBrain API key: '; read -rs FACELESS_API_KEY; echo
mkdir -p "$HOME/.config/facelessbrain" && chmod 700 "$HOME/.config/facelessbrain"
(umask 077 && printf '%s' "$FACELESS_API_KEY" > "$HOME/.config/facelessbrain/key") && chmod 600 "$HOME/.config/facelessbrain/key"
echo "Key file: $HOME/.config/facelessbrain/key"
unset FACELESS_API_KEY
```

The key is never exported, and the last line removes it from the terminal, so programs you start later from this terminal never see it.

Use the printed path as `FACELESS_API_KEY_FILE` below. Your AI app's config then holds only the path, never the key.

## Client config example

```json
{
  "mcpServers": {
    "facelessbrain": {
      "command": "npx",
      "args": ["-y", "@facelessbrain/mcp@1.0.3"],
      "env": {
        "FACELESS_API_KEY_FILE": "/Users/you/.config/facelessbrain/key",
        "FACELESS_MCP_URL": "https://facelessbrain.com"
      }
    }
  }
}
```

To also upload from your Desktop (or any other folder), add one more line to `env`, for example `"FACELESS_MCP_ALLOWED_DIRS": "/Users/you/Desktop"`.

Codex:

```sh
codex mcp add facelessbrain-files --env FACELESS_API_KEY_FILE="$HOME/.config/facelessbrain/key" --env FACELESS_MCP_URL=https://facelessbrain.com -- npx -y @facelessbrain/mcp@1.0.3
```

## Source and releases

This repository contains only the bridge: no other FacelessBrain code. Every version is published from this repository's `publish` workflow with npm provenance, so the npm page shows the exact commit it was built from. Report a security problem to support@facelessbrain.com.

## License

MIT — see [LICENSE](LICENSE).
