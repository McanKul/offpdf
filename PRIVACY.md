# Desktop privacy

**OffPDF edits PDFs on your computer.** You can disconnect from the internet
before opening a document. The desktop app needs no account, uploads no files
and sends no analytics or telemetry. It doesn't check for updates automatically.

This page covers the desktop app in this repository. The
[mobile app](https://offpdf.com/mobile/privacy) and
[website](https://offpdf.com/privacy-policy) have separate privacy notices.

## What happens when you open a PDF?

The app reads the file from disk. Its local engines and built-in viewer work
with page previews, extracted text and other document data on the same computer.
OffPDF doesn't send the file, its name, paths, contents or metadata to a server.

In PDF Canvas, **Load device fonts** reads eligible fonts locally. If you choose
one for a selection, OffPDF embeds it in the saved PDF. It doesn't fetch a font
from a website.

## What stays on disk?

- **Files you save.** The editor writes a new copy. Choose a local folder if
  you don't want a separate backup or sync service to copy it elsewhere.
- **Recent activity.** OffPDF remembers up to 25 jobs, including the tool,
  label, status, time, output paths and any short error message. Labels and
  paths can reveal filenames.
- **Preferences.** The app remembers your theme, last output folder, OCR
  languages and whether you dismissed the large-file notice.
- **Temporary files.** Previews and conversions can leave cached pages,
  thumbnails or working files. The text editor can keep a full working copy of
  an open PDF. It releases that copy when no longer needed and attempts to
  clear leftover text-edit copies at exit and on the next start. Other caches
  can outlive a job.

## Clearing local traces

On a shared computer, finish your jobs and close the documents first.

1. On **Home → Recent activity**, choose **Clear** to remove the job list.
   This doesn't delete saved PDFs or clear the temporary folder.
2. In **Settings → Temporary files**, choose **Open folder** to inspect the
   cache or **Clear temp files** to clear it. This isn't a secure erase.

## Sharing a document or reporting a problem

Editing a word, cropping a photo or covering text with a shape isn't a privacy
scrub. Check the copy for other occurrences, metadata, comments and attachments
before sharing it.

**Send feedback** opens your email app. For public bug reports, use invented
text and remove filenames and paths from screenshots or logs. Follow the
[security policy](./SECURITY.md) for sensitive reports.
