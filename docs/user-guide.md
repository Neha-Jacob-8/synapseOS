# SynapseOS — user guide

SynapseOS keeps your work in one private workspace: your tasks, the documents
you upload, and the meetings you record. Nobody else can see your workspace —
not your colleagues, and not system administrators. The one exception is HR,
described at the end.

## Signing in

Your HR team creates your account and gives you a temporary password. The
first time you sign in you will be asked to choose your own. After too many
wrong passwords in a row, wait a minute before trying again.

## The dashboard

Your landing page shows what is overdue and due soon, recent meetings and
documents, and anything still being processed. **Suggestions** (if your
organisation has them switched on) propose up to three tasks to work on next,
with a reason for each — they are suggestions only and change nothing.

## Tasks

Create tasks with a title, an optional description, a priority (low to
urgent) and a due date. Move them from *To do* to *In progress* to *Done*.
Overdue tasks are highlighted. Tasks you accept from a meeting say which
meeting they came from.

## Documents

Upload PDF, Word (.docx), plain-text or Markdown files up to 50 MB. Each one is
read and summarised in the background — a few seconds for most files — and
then shows a short summary and key points, and becomes searchable.

If processing fails, the document says why. Some failures need you to act (a
password-protected PDF, or a scan with no text in it — export a text version);
others are temporary, and **Retry** runs the failed step again.

If your organisation scans uploads for malware, a file the scanner flags is
rejected with the reason shown, and deleted; it cannot be retried or
downloaded. Ask IT if you believe it was flagged by mistake.

## Meetings

Upload a recording (MP3, M4A, WAV, WebM, OGG, FLAC, or MP4 and WebM video) up to 500 MB
and 4 hours. SynapseOS transcribes it, then writes a summary, key points and
**action items**. Long recordings take a few minutes.

- The **transcript** is available as soon as transcription finishes, with a
  timestamp on every line. It does not label who was speaking.
- **Action items** are proposals. For each one you can **accept** it (it
  becomes a task in *your* task list — you can edit the title, priority and
  due date first), or **discard** it (you can still accept it later). An item
  that mentions a colleague — "Sam will draft the runbook" — still becomes a
  task in your list, never in Sam's; share it with them yourself.
- Deleting a task you accepted does not remove the action item from the
  meeting's record.

Transcription can mishear names and technical terms, especially on poor
audio. The transcript is always shown next to the summary so you can check,
and you can **correct any line** with the pencil next to it — search then
finds the corrected words, and you can revert to the original at any time.
After correcting, **Regenerate summary** rewrites the summary from the
corrected transcript. Action items you already accepted or discarded stay as
they are; only undecided ones are replaced.

## Search

Search finds tasks, documents and meetings by what they say, not only by
exact words — "rollback plan" also finds "how we undo a bad deploy". Filter by
type to narrow it down. Search only ever covers your own workspace.

## The assistant

Ask questions in plain language: "what's overdue?", "what did we decide in the
billing sync?", "summarise my last meeting and list my open tasks". The
assistant answers from your workspace and links to the tasks, meetings and
documents it used.

- **It never changes anything on its own.** If you ask it to create or update
  a task, it proposes the change and you confirm or cancel it.
- It only knows what is in your workspace, and says so when it cannot find
  something rather than guessing.
- There is a daily limit on assistant use; it resets at midnight UTC.

Everything the assistant does can also be done through the normal screens.

## HR access

HR can open an employee's workspace when there is a reason to — for example,
a grievance review — and must state that reason. **Every such access is
recorded** in an audit log that HR cannot change and that administrators
review. While HR is working in your workspace, the screen shows a clear
banner. HR's assistant conversations about your workspace are theirs, not
yours, and you cannot see them; they cannot see your conversations either.

From inside an employee's workspace, HR can also **reassign** one of their
tasks to another active employee — for example when someone moves team or
goes on leave. The task leaves the first workspace and appears in the
second, and the move is recorded in the audit log. Nobody else can move a
task: employees cannot hand their own tasks to a colleague, and
administrators cannot open employee workspaces at all.

## For administrators

**Assistant Usage** shows, for the last day, week, month or quarter, how
often each assistant agent ran, how many runs failed, the tokens they used
(and how much came from the provider's cache), and how many specialists the
assistant consults per question on average. It shows counts only — never what
anyone asked. A rising number of specialists per question is the first sign
that the assistant is routing questions badly.
