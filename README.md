# NTLT (New Triage Log Tool)

A Chrome extension that exports Moveworks **Built-in Plugin Logs** to Excel.

Moveworks has no built-in way to download or export these logs in bulk. NTLT exports every log in the time range you choose, including the full log body, to an `.xlsx` file.

## Why use it

NTLT was created to help improve ticket triage accuracy. With the predictions for a whole time range in one place, you can:

- see all the values that were predicted for each ticket
- see which candidate ranked highest, and its score
- see which other values were considered
- use what you find to refine your settings, then export again to compare

The full prediction details are in the **Log Body** column. Searching for an assignment group also puts the group Triage chose and its score in their own columns (see [Output](#output)).

## Install

1. On this page, click **Code > Download ZIP**, then unzip the file.
2. In Chrome, open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the folder that contains `manifest.json`.
4. Optional: pin NTLT from the Extensions (puzzle piece) menu so its icon stays visible.

Requires Chrome 116 or later, and a Moveworks account that can view the Built-in Plugin Logs.

## Use

1. In Moveworks, go to **Setup > Organization Details > Audit Logs > Built-in Plugin Logs**.
2. Set the duration to the time frame you want. The default is "Last 6 Hours".
3. Set the **Log Type** to `triage.route_ticket`.
4. Once the data you're interested in is displayed, click the **NTLT** icon.
5. To look for specific assignment groups, enter their names in the search box, one per line. Leave it blank if you only want the full export.
6. Check **Partial match** to find names that contain your text. For example, `ster` matches "Mister", "Master" and "keister". Unchecked, the whole name must match. Upper and lower case are treated the same either way.
7. Click **Start export**.

A panel at the bottom right of the page shows progress. Keep the tab open until it says "Finished". **Stop & save** ends the export early and saves what has been collected so far.

If Chrome asks whether the site may download multiple files, choose **Allow**. A search saves two files.

## Output

| File | When | Contents |
| --- | --- | --- |
| `Plugin_Logs_YYYYMMDD_HHMM.xlsx` | Every export | All logs in the range: timestamp, trace ID, ID (such as the ticket number) and log body |
| `Plugin_Logs_Matches_YYYYMMDD_HHMM.xlsx` | Only when you enter search values | The matching logs, plus the assignment group, its score and the search value that matched |

- The search looks only at the assignment group **Triage chose** for each ticket. Groups that were considered but not chosen do not match, and neither do tickets where Triage chose no group (for example, because no candidate scored high enough).
- The group Triage chose is not always the one with the highest score. The Score column shows the best score listed for the chosen group.
- The search does not filter the main file, which always contains every log.
- Log bodies too long for one Excel cell continue in extra columns, such as "Log Body (cont. 2)".
- If any logs could not be read, an **Errors** sheet lists them.

## Troubleshooting

- **"This tab is not a Moveworks page"**: switch to your Moveworks tab and click the icon again.
- **"No log table found"**: open the Built-in Plugin Logs page (step 1 above) and start again.
- **The export is slow and the panel says "Row-by-row mode"**: NTLT could not use the faster method, so it is opening each log in turn. Leave the tab visible and don't click in the table while it runs.
- **It stopped working after a Moveworks update**: NTLT relies on the current page layout and may need to be updated.

## Privacy

NTLT runs in your browser with your existing Moveworks sign-in and sends requests only to your own Moveworks site. The exported files can contain ticket and employee details, so store and share them accordingly.

## Credits

Excel files are written with [SheetJS Community Edition](https://sheetjs.com) 0.18.5, licensed under Apache 2.0 (see `xlsx.LICENSE.txt`).

NTLT is an unofficial tool and is not affiliated with or endorsed by Moveworks.

## License

[MIT](LICENSE). You are free to use, change and share NTLT. If you share it, or a substantial part of it, you must keep the copyright notice, which credits Patrick Logan ([plogan26](https://github.com/plogan26)) and links to this repository.
