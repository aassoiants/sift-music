# Sift v0.6.0 - Release Notes

**Sift: SoundCloud, Tuned to You**

---

## New features

- **Play history.** Sift now keeps a private, local record of what you actually play through it: the set or track, who posted it, the time you started, and how long you listened. It is a forward record, built as you listen, so a year from now you can look back on what you played most. Export it any time as JSON from the menu. A capture line in the menu shows when the last play was logged, so a long gap is easy to spot.

## Improvements

- **No storage cap.** Sift now uses unlimited local storage, so a full year of play history and your saved moments cannot hit the browser's default limit and start failing to save.
- **Leaner update backups.** Before each update, Sift freezes a copy of your moments and your play history so nothing is lost if a new version misbehaves. It now keeps only the two most recent frozen copies of each, instead of one for every version ever shipped.

## Fixes and hardening

- **Safer text and link rendering.** All text pulled from SoundCloud is escaped for every HTML character before display, and track links are followed only when they are https.
- **Tighter API and media boundaries.** The SoundCloud OAuth token is only ever sent to api-v2.soundcloud.com across every paginated fetch, resolved audio URLs are checked to be on SoundCloud's own CDN before playback, and the background handler accepts messages only from Sift itself and only the write actions it uses.

## Install

1. Download the `.zip` from GitHub Releases
2. Unzip to a folder
3. Go to `chrome://extensions` and enable Developer Mode
4. Click "Load unpacked" and select the `extension` folder
5. Visit soundcloud.com and log in
6. Click the Sift icon and generate your queue
