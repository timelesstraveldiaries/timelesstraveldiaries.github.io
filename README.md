# Timeless Travel Diaries

A small, responsive static site published with GitHub Pages.

## Publishing

The GitHub Actions workflow in `.github/workflows/pages.yml` deploys the site on every push to `main`. In the repository settings, set **Pages → Build and deployment → Source** to **GitHub Actions**.

## Post to TikTok

`/tiktok/` is a small page for connecting the Timeless Travel Diaries TikTok account and posting a video through TikTok's Content Posting API. It works together with a helper that runs on your own computer, so the TikTok client secret never goes into this public site. See [`tools/tiktok-helper/README.md`](tools/tiktok-helper/README.md) for setup and for recording the demo for TikTok's app review.
