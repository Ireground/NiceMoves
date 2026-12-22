# NiceMoves

Make animals dance. Load a short video clip and a song, then jog the clip back and forth on a big slider (or a MIDI fader) in time with the music. NiceMoves records your moves as a curve and renders a full **1920×1080** video at the clip's own frame rate, ready to drop into Premiere.

## Install
Go to **Releases** (right side of this page), download `NiceMoves_…_x64-setup.exe`, and run it.
Windows may say "Windows protected your PC" because the app isn't signed: click **More info → Run anyway**.

## How it works
1. Drop a clip (action-cam / camcorder MP4 etc.) and a song on the window.
2. Choose how much of the clip the slider covers (**Slider covers**, or drag the gold box on the clip strip). A small range gives fine control.
3. Arm **●**, press **Play** (Space) and drag the slider to the beat. The song always plays normally; only the video follows your hand. Let go and the animal freezes.
4. **Smoothing** turns jerky jumps into glides. It's applied to the saved curve, so you can change it after recording.
5. Fix a part by recording over it (put the playhead there, or use a loop). Only the part you touch is replaced. **Latch** keeps writing until you stop; **Touch** writes only while you hold the slider.
6. **In / Out** (I and O keys) mark two frames on the clip. **⇄ Auto-bounce** opens as a side panel and generates the classic forward/back dance on the beat between In and Out. Changes show up live; press Space (or ▶ Preview) to watch it, then **Keep it** or **Cancel**.
   **🔒 Keep within In/Out** (K) stops every move from going before In or after Out: while recording, in playback, in Auto-bounce and in the export (only Auto-bounce's **Drift** may go a few frames past).
   In the curve editor, **drag the dashed In or Out line** up or down to stretch or squeeze your moves (the other line stays put). When a loop is on, only the moves inside the loop change. With the Auto-bounce panel open, dragging a line just moves the bounce's A or B.
   **◆ Stops** (S): up to 3 stops between In and Out. With Keep within In/Out on, each new move to the right only reaches the next stop (then the next, then Out), in order or at random. Optionally the way back stops at them too. Auto-bounce can visit the stops as well (🎲 Reshuffle for a new random order). Drag In, Out and stops on the clip strip; double-click a stop there to remove it.
   **Drift** (in the Auto-bounce panel) makes the dance less robotic. The first pass lands exactly on In, every stop and Out; from the second pass on, each landing misses by a random number of frames. The slider sets how far (3 to 20): at 10, up to 4 frames before the mark or 6 after it. 🎲 gives new random misses. The glow around the marks on the clip strip shows where it can land. Drift may go slightly past In and Out even with Keep within In/Out on; your own slider moves still stay inside.
   Without a song loaded, the panel asks for a **Length** in seconds; everything after the bounce is removed.
7. **⤢ Big editor** (F) makes the curve lane take most of the window. **Height: Slider range** zooms it to the part of the clip you're using; Shift + wheel zooms up/down freely. Frame lines appear when zoomed in far enough.
8. **Export video…** renders from the original file (not a screen recording):
   - **Sharp**: nearest real frame. **Blend**: mixes neighbouring frames on slow moves.
   - **Optical flow 2× / 3×**: makes new in-between frames from the motion (like a slow-mo clip) before picking frames. Smoothest; slower.
   - Video only by default (sync the song in Premiere). The file name says where in the song it starts if you export a loop region.

Projects are saved as `.nicemoves` files (moves, takes, BPM, slider range). The clip and song are referenced, not copied.

## MIDI
🎛 MIDI → **Learn**, then move a fader. Faders that send pitch bend (Mackie-style) give 14-bit resolution. Endless encoders / DJ jog wheels work in **Endless encoder** mode. Play/Stop and Record can be mapped to buttons.

## Shortcuts
Space play/stop · R arm · L loop · Home start · ←/→ one frame · T tap tempo · B auto-bounce · 1–5 slider range · Ctrl+Z/Y undo/redo · Ctrl+S save · Ctrl+E export.
Timeline: wheel scrolls, Ctrl+wheel zooms, drag on the ruler to set the loop (snaps to beats; hold Alt for free), ✎ Draw / ⌫ Erase in the curve lane.

## How it's built
Electron app (`src/`). `src/engine.js` drives the bundled ffmpeg (via `ffmpeg-static`): it decodes preview frames, then for export decodes the used part of the clip to 1080p raw frames (optionally motion-interpolated with `minterpolate`), builds each output frame from the move curve and pipes it to x264 / ProRes. GitHub Actions builds the installer on every push to `main`.
