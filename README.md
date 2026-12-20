# flysto-mcp

An [MCP](https://modelcontextprotocol.io) server for the [FlySto](https://www.flysto.net) Public API. It lets Claude (or any MCP client) query your flights, upload avionics logs, summarize engine data and review flags in your FlySto account.

**Unofficial.** This is a community project, not made or endorsed by FlySto.

Status: v0.3, early. The FlySto Public API itself is an early preview, so endpoints may change.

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
| `flysto_summarize_flight_data` | Per-column min, max, mean, first, last and the UTC time of the min and max for one flight, from its original log. Sliced to the flight's time window (`phase: "block"` or `"airborne"`), so multi-flight Dynon exports work. Filter with `columns`, for example `["CHT", "EGT", "Angle of Attack"]` |
| `flysto_download_log_file` | Save an original log file to a local folder |

Write (left out when `FLYSTO_READ_ONLY=1`)

| Tool | What it does |
| --- | --- |
| `flysto_upload_log` | Upload only the data FlySto doesn't have yet from one log file (see below), then wait briefly and report the logs created. Supports `dry_run` |
| `flysto_upload_folder` | The same for every log file in a folder (a Dynon USB stick or a G3X `data_log` folder). Supports `dry_run` |
| `flysto_set_log_tags`, `flysto_set_log_remarks`, `flysto_set_log_crew`, `flysto_set_log_value` | Change tags, remarks, crew, weight, fuel and aircraft totals on a log |
| `flysto_set_flag_status`, `flysto_set_flag_tags`, `flysto_set_flag_remarks` | Review flags: included, excluded or unreviewed, plus tags and remarks |

Write tools carry MCP annotations (`destructiveHint` and so on), so clients like Claude ask before running them.

The API only returns logs whose aircraft and original file are in your own account. Flights shared with you, or where you are only listed as crew, are not visible.

## Uploading only new data

Dynon SkyView and HDX `USER_LOG_DATA` exports hold the whole on-screen log buffer: every power-on session still in memory, often weeks or months of flights in one 50 MB file. Each new export repeats everything from the last one, and FlySto's duplicate check only catches files with identical content.

So by default the upload tools don't send the whole file. They:

1. Work out the aircraft: from the tail number in a Dynon export's file name (`YYYY-MM-DD-<tail>-SN<serial>-...-USER_LOG_DATA.csv`), the `aircraft` argument, or the only aircraft in the account.
2. Ask FlySto for that aircraft's newest logs (all types, so engine runs count) and take the latest time it reports (shutdown, brakes on, landing) as the cutoff.
3. Split the file into power-on sessions (Dynon `Session Time` restarts at each power-on) and keep only the sessions that start after the cutoff. Sessions are kept whole, including rows logged before the GPS had a fix. The header is kept and the kept rows are byte-for-byte the original.
4. Upload nothing if no session is newer.

In testing on a real HDX export, a 54 MB file with 60 sessions became a 0.4 MB upload holding the three new sessions.

The cutoff is read fresh on every call. In a folder, files are handled oldest first and the cutoff moves past each one, so overlapping exports never send a session twice. Use `dry_run` to see the cutoff and what would be sent, `cutoff` to set it yourself, or `only_new: false` to upload a file whole.

Garmin G3X and G1000 logs (one flight per file, local time plus `UTCOfst`) work the same way: a file with nothing newer than the cutoff is skipped.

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

2. Install one of these ways.

**Claude Desktop extension.** Download `flysto-mcp.mcpb` from the [latest release](https://github.com/k3it/flysto-mcp/releases/latest), double-click it, and paste your token when asked.

**Claude Code plugin.**

```
/plugin marketplace add k3it/flysto-mcp
/plugin install flysto-logs@flysto
```

**From npm** (not published yet), in any MCP client: command `npx`, arguments `-y flysto-mcp@0.3.0`, with `FLYSTO_API_TOKEN` in the environment.

### From source

Build:

   ```sh
   git clone https://github.com/k3it/flysto-mcp.git
   cd flysto-mcp
   npm install
   npm run build
   ```

Then add it to Claude Desktop (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS):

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

- "Upload the new flights from the Dynon export on my USB stick and tell me what FlySto created."
- "For yesterday's flight, show airborne AOA and indicated airspeed, and when AOA peaked."
- "List my flights in the last 30 days out of KDEN and show any Yellow or Red flags."
- "For my last flight, summarize CHT, EGT and oil temperature from the original G3X log."
- "Go through unreviewed flags from this week, explain each one, and mark the false alarms as excluded after I confirm."
- "Tag all flights between KDEN and KASE this month as 'commute'."

## Notes

- Uploads: FlySto needs a ZIP with exactly one log file. Plain files are zipped automatically. Re-uploading the same content returns the existing file ID and creates no new logs.
- Processing: `flysto_upload_log` checks processing state a few times with growing gaps (up to `wait_seconds`, default 30). FlySto asks clients not to poll hard; for unattended pipelines use the `log-file-processing` webhook instead.
- Timestamps: Dynon `GPS Date & Time` is read as UTC. For roughly the first 12 minutes after power-on it can run about 17 s ahead, until the GPS receiver learns the GPS to UTC leap-second offset; that doesn't matter for cutoffs or summaries. Garmin logs use `Lcl Date`, `Lcl Time` and `UTCOfst`.
- CSVs are read generically: lines starting with `#` are metadata, and a second header row (as in G3X logs) is merged into the column names. Files without a recognized time column are uploaded whole and summarized whole.

## Development

```sh
npm install
npm test   # builds, then runs the tests in test/ (synthetic data only)
npm run build:bundles   # plugin/server/index.mjs and build/flysto-mcp.mcpb
```

## Roadmap

- Webhook receiver (Cloudflare Worker) for new logs, flags and processed uploads
- Remote (HTTP) transport for use from claude.ai and mobile, read-only token
- More phases for summaries (takeoff, climb, cruise, approach)

## License

MIT
