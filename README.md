# Clip Desk

A local video editor for cutting, annotating and colour-looking clips, rendered with ffmpeg.

## Run it

1. Install Node 18+ and ffmpeg (`ffmpeg` and `ffprobe` must be on your PATH).
   - macOS: `brew install ffmpeg`
   - Windows: `winget install ffmpeg`
   - Ubuntu/Debian: `sudo apt install ffmpeg`
2. In this folder run `node server.js` (no npm install needed).
3. Open http://localhost:5173

Optional: `PORT=8080 node server.js`, and `CLIPDESK_DATA=/some/dir` to move the data folder.

## Use it

- Type a folder path in the side nav and press Scan. Footage, B-roll and Clips each have their own folder and tab.
- Click a video. The playhead selects the clip under it.
  - Split (S): cuts the selected clip at the playhead.
  - Merge (M): joins the selected clip with the next one (or the previous one if it is last) back into a single clip. Undo restores it.
  - Delete left (Q) / Delete right (W): trim the selected clip and close the gap.
  - Auto delete silences: scans the source audio with ffmpeg and removes every quiet gap from all kept clips. Defaults to -38 dB and 0.30 s; adjust the two toolbar fields first if needed.
  - Space plays, left/right arrows step a frame (Shift = 1 second), up/down jump to the start/end of the current clip, Ctrl/Cmd+Z undoes.
- Precision: timecodes show milliseconds; splits/trims/ranges allow 1 ms steps (Alt+←/→), and the "Go to" field jumps to an exact time (`12.345` or `01:02.345`). ffmpeg trims use microsecond values; clips shorter than one source frame are expanded to one frame on export so they still render.
- Playback speed: use the Speed buttons (0.5×, 1×, 1.5×, 2×, 4×), type any value in the speed field (0.1×–16×, e.g. 0.75 or 1.2), or use `[` / `]` to step through speeds. Your choice is saved in `data/config.json` and restored on reload. Saving applies that speed to the exported video: the file is re-timed and audio pitch is preserved, so its length matches the preview.
- Playback range: press I at the playhead to set the in point, O to set the out point (or Shift-drag across the timeline). Play then starts at the in point and stops at the out point instead of playing the whole timeline. Toggle "Loop range" to repeat it, "Clear range" (or R) to go back to full playback. The range is preview-only; saving still uses the full edited timeline.
- Write a note per clip, and pick a filter preset (applies to the selected clip, or the whole video).
- Edits (cuts, notes, filters) are saved automatically as a list in `data/edits.json`. Your video file is untouched until you press Save to disk.
- "AI description" (reads `GEMINI_API_KEY` / `GEMINI_MODEL` from `.env.local` automatically, or the shell environment) turns your clip notes into `{ emotions, emotional_description, narration_fit }` via `prompt.js` / `emotionDescriber.js`. "Save description" embeds colon-labelled text (`Feeling: ... Emotions: ... Narration: ...`) in the file's description tag using a stream copy (`-map 0 -c copy`), so no video/audio is re-encoded. The raw JSON is kept alongside the clip in `data/clipdesk.progress.json` (`ai` field) for exact recovery; empty fields stay explicit.
- Progress is tracked per file in `data/clipdesk.progress.json`: saved edit, embedded description, and your own "Ready" marker. The file list shows an `Edit` or `Ready` badge; a clip is Ready only when all three are present. The Ready button in the toolbar toggles your marker.
- Save to disk asks permission first: Overwrite file (with an optional `.bak` backup), or Save as new file (`name_edit.mp4`). The render goes to a temporary file in the same folder and replaces the original only if ffmpeg succeeds.
- **Save as** writes a separate clip without touching the original. If a playback range is set, only that range is rendered; otherwise the whole edited timeline is saved. Useful for quickly cutting out one section while previewing. New files get their own `clip_NNN` title and inherit the notes as the description tag.
- Folders view: change paths, rescan, search, rename, move between folders, or trash a file (moved into `.clipdesk-trash`, never deleted).
- Delete file (editor toolbar): permanently removes the open video from disk after confirmation, and discards its saved edits. This cannot be undone; use Trash in the Folders view for a recoverable removal.
- Every file gets a stable title from its folder's count (`clip_001`, `clip_002`, …) stored in `data/titles.json`. Numbers are per folder and are never reused, so they do not shift when files are added or removed. The title is shown in the file lists and written into the video's `title` tag when you Save to disk. "Embed title" writes the tag on its own with a stream copy (no re-encoding), with an optional backup.
- "Embed description" builds a description from your clip notes (`Clip 1: …`, one per line) and writes it into the video's `description` tag with the same stream copy. Saving to disk also writes the notes as the description tag in the same re-encode pass. Both tags live inside the actual video file; verify with `ffprobe -v error -show_entries format_tags=title,description file.mp4`.

## Shortcuts

Press `?` (or the `?` button in the header) for the full shortcut list. Space plays/pauses globally; `S`/`M` split/merge, `Q`/`W` trim, `I`/`O` range, `R`/`L` clear/loop, `K` ready, `A` apply filter to all, `G`/`D`/`B` AI/save/save-with-backup description, `T`/`E` embed title/description, `V`/`F` views/folder path, Ctrl/Cmd+S save, Ctrl/Cmd+Shift+S save as, Ctrl/Cmd+Z undo.

## Notes

- The server listens on 127.0.0.1 only and refuses any file outside your three folders.
- On startup, the server tests for a usable GPU encoder (VideoToolbox, NVENC, Quick Sync or AMF) and uses it for all video encoding, with hardware decoding when available. If a GPU job fails, it automatically retries that job with `libx264`. The chosen encoder is printed in the terminal. Silence detection and AAC audio remain CPU-side because FFmpeg has no GPU implementations for them.
- Saving re-encodes (H.264, AAC 192k). With no GPU it uses `libx264` at CRF 18; with a GPU it uses quality-equivalent hardware settings. Filter presets are defined in `server.js` (`PRESETS`): `css` is the live preview, `ff` is the ffmpeg filter used on save. Add your own there.
- Formats the browser cannot play (avi, some mkv/hevc) get a 720p preview copy generated automatically in `data/proxy`. Saving always uses the original file.
