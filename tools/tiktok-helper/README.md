# Post to TikTok: setup and demo recording

The page at `/tiktok/` lets the Timeless Travel Diaries account connect TikTok, pick a video and post it with TikTok's Content Posting API (Direct Post).

## How it fits together

```
Browser: timelesstraveldiaries.github.io/tiktok/      (public, static, no secrets)
   │  1. "Continue with TikTok" → www.tiktok.com/v2/auth/authorize/
   │  2. TikTok sends you back to /tiktok/callback/?code=…&state=…
   │  3. The page hands the one-time code to the helper
   ▼
Helper on your PC: http://127.0.0.1:8765               (tiktok_helper.py)
   │  holds the client secret and the access token in memory only
   ▼
open.tiktokapis.com  (token, creator info, video init, upload, status)
```

TikTok's token exchange (`POST /v2/oauth/token/`) needs the app's **client secret**, and the web flow has no PKCE option, so it can't safely run inside a public static site. The helper does every call that needs the secret or the user's token. It listens only on `127.0.0.1` and only answers pages from `https://timelesstraveldiaries.github.io`.

Nothing secret is stored in this repository or on disk. The helper reads the secret from, in order:

1. the `TIKTOK_CLIENT_SECRET` environment variable,
2. Windows Credential Manager through the optional `keyring` Python package (service `timeless-travel-diaries`, user name `tiktok_client_secret`; change the service with `TIKTOK_KEYRING_SERVICE`),
3. a hidden prompt when it starts.

The client key works the same way (`TIKTOK_CLIENT_KEY`, or `tiktok_client_key` in Credential Manager, or a prompt).

## One-time setup in the TikTok developer portal

1. In your app's **Login Kit** settings, add this redirect URI exactly, trailing slash included:
   `https://timelesstraveldiaries.github.io/tiktok/callback/`
2. Check the app has the scopes `user.info.basic`, `video.upload` and `video.publish`, with Direct Post turned on.
3. Add your TikTok account as a target user in the app's **Sandbox** if you're testing there.
4. While the app is unaudited, TikTok only lets it post to a **private** TikTok account, and every post is **Only me**. Set the TikTok account to private before recording (TikTok app → Settings and privacy → Privacy → Private account).

## Run the helper (Windows)

Needs Python 3.9 or newer, no extra packages.

```powershell
cd path\to\timelesstraveldiaries.github.io
python tools\tiktok-helper\tiktok_helper.py
```

Enter the client key and secret when asked (or set them in Credential Manager first). Leave the window open.

## Recording the demo for TikTok's app review

Use Chrome or Edge on the same PC that runs the helper. TikTok asks for the complete end-to-end flow, so record one take from start to finish:

1. Start the helper, then start the screen recording.
2. Open `https://timelesstraveldiaries.github.io/` and click **Post to TikTok** in the menu.
3. If the browser asks to let the site reach devices on your local network, choose **Allow** (this is the page talking to the helper on your own PC).
4. Click **Continue with TikTok**. Sign in on TikTok and show the permissions screen, then allow it.
5. You land back on the site, and the page shows your TikTok name and photo under **Posting to**.
6. Choose a short travel video. Show the preview playing for a moment.
7. Edit the title, pick **Only me** under **Who can view this video**, and show the Comment, Duet and Stitch options and the **Disclose video content** switch (leave it off unless the video is promotional).
8. Point at the line that says "By posting, you agree to TikTok's Music Usage Confirmation", then click **Post to TikTok**.
9. Let the status steps run to **Posted**.
10. Open the TikTok app or tiktok.com on your profile and show the new private video.
11. Optional: click **Disconnect** to show the connection can be removed.

Keep the client secret, the helper window's prompt and the browser's address bar during step 4's sign-in out of the shot if they show anything private.

## Troubleshooting

- **"Start the publishing helper"** — the helper isn't running, or the browser blocked it. Start it and click **Try again**.
- **`unaudited_client_can_only_post_to_private_accounts`** — set the TikTok account to private.
- **Redirect URI mismatch on TikTok's page** — the URI in the portal must match `https://timelesstraveldiaries.github.io/tiktok/callback/` exactly.
- **Safari** — Safari blocks a secure page from calling `http://127.0.0.1`, so use Chrome, Edge or Firefox.
