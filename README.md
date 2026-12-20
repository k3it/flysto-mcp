# flysto-mcp

An [MCP](https://modelcontextprotocol.io) server for the [FlySto](https://www.flysto.net) Public API. It lets Claude (or any MCP client) query your flights, upload avionics logs, summarize engine data and review flags in your FlySto account.

Status: v0.1, early. The FlySto Public API itself is an early preview, so endpoints may change.

API reference: [FlySto Public API docs](https://flysto.youtrack.cloud/articles/CS-A-5) and [Swagger](https://www.flysto.net/public-api/swagger).

## Tools

Read

| Tool | What it does |
| --- | --- |
| `flysto_list_logs` | List flights with filters (date range, airports, aircraft, crew, tags), paging and incremental sync |
| `flysto_get_log` | One log with times, distances, crew, takeoffs, approaches and flags |
| `flysto_list_aircraft` | Aircraft and aircraft groups with IDs |
| `flysto_list_crew` | Crew members with IDs |
| `flysto_check_upload` | Processing state of an uploaded file and the logs it created |
| `flysto_summarize_log_file` | Download an original log (for example a G3X CSV) and return per-column min, max, mean, first and last, optionally filtered (`["CHT", "EGT", "Oil"]`) |
| `flysto_download_log_file` | Save an original log file to a local folder |

Write (left out when `FLYSTO_READ_ONLY=1`)

| Tool | What it does |
| --- | --- |
| `flysto_upload_log` | Upload one log file (zipped automatically), then wait briefly and report the logs created |
| `flysto_upload_folder` | Upload log files from a folder, such as the G3X SD card `data_log` folder. FlySto skips duplicates by content. Supports `dry_run` |
| `flysto_set_log_tags`, `flysto_set_log_remarks`, `flysto_set_log_crew`, `flysto_set_log_value` | Change tags, remarks, crew, weight, fuel and aircraft totals on a log |
| `flysto_set_flag_status`, `flysto_set_flag_tags`, `flysto_set_flag_remarks` | Review flags: included, excluded or unreviewed, plus tags and remarks |

Write tools carry MCP annotations (`destructiveHint` and so on), so clients like Claude ask before running them.

The API only returns logs whose aircraft and original file are in your own account. Flights shared with you, or where you are only listed as crew, are not visible.

## Setup

1. Create an API token at <https://www.flysto.net/account/api>. Pick only the permissions you need. For everything in this server:
   - Export flight list or individual flights
   - Get aircraft list
   - Export crew list
   - Upload log files
   - Get processing state and created flights of an uploaded file
   - Download source log files
   - Assign flight crew, Change flight tags, Change flight remarks
   - Set adjustable flight values such as weight, fuel and total times
   - Change flag status, tags and remarks

   For a read-only setup, give the token only the read permissions and set `FLYSTO_READ_ONLY=1`.

2. Build:

   ```sh
   git clone https://github.com/k3it/flysto-mcp.git
   cd flysto-mcp
   npm install
   npm run build
   ```

3. Add it to Claude Desktop (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS):

   ```json
   {
     "mcpServers": {
       "flysto": {
         "command": "node",
         "args": ["/absolute/path/to/flysto-mcp/dist/index.js"],
         "env": {
           "FLYSTO_API_TOKEN": "your-token-here"
         }
       }
     }
   }
   ```

   Or with Claude Code:

   ```sh
   claude mcp add flysto -e FLYSTO_API_TOKEN=your-token-here -- node /absolute/path/to/flysto-mcp/dist/index.js
   ```

   Restart Claude Desktop after editing the config.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `FLYSTO_API_TOKEN` | (required) | FlySto API token |
| `FLYSTO_READ_ONLY` | off | `1` hides all write and upload tools |
| `FLYSTO_BASE_URL` | `https://www.flysto.net/public-api` | Override for testing |

## Example prompts

- "Upload the new logs from /Volumes/G3X/data_log and tell me what flights FlySto created."
- "List my flights in the last 30 days out of KDEN and show any Yellow or Red flags."
- "For my last flight, summarize CHT, EGT and oil temperature from the original G3X log."
- "Go through unreviewed flags from this week, explain each one, and mark the false alarms as excluded after I confirm."
- "Tag all flights between KDEN and KASE this month as 'commute'."

## Notes

- Uploads: FlySto needs a ZIP with exactly one log file. Plain files are zipped automatically. Re-uploading the same content returns the existing file ID and creates no new logs.
- Processing: `flysto_upload_log` checks processing state a few times with growing gaps (up to `wait_seconds`, default 30). FlySto asks clients not to poll hard; for unattended pipelines use the `log-file-processing` webhook instead.
- Log summaries read CSV logs generically: lines starting with `#` are metadata, and a second header row (as in G3X logs) is merged into the column names.

## Roadmap

- Webhook receiver (Cloudflare Worker) for new logs, flags and processed uploads
- Remote (HTTP) transport for use from claude.ai and mobile, read-only token
- Phase-aware engine summaries (takeoff, climb, cruise) for G3X logs

## License

MIT
