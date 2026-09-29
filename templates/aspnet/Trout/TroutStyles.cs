using System;

namespace Trout.AspNetCore;

/// <summary>
/// The pages' stylesheet, inlined so the board needs no static files wired into
/// the host and cannot collide with the host's own CSS. Light and dark follow the
/// viewer's system setting.
/// </summary>
public static class TroutStyles
{
    public const string Css = """
:root {
  --t-bg: #f6f7f9; --t-surface: #ffffff; --t-sunken: #eef0f3; --t-border: #dfe2e7;
  --t-text: #1c2026; --t-muted: #5e6672; --t-faint: #8a919c; --t-accent: #2458c6;
  --t-agent: #eef3fd; --t-agent-border: #c9d8f6; --t-on-accent: #ffffff;
  --t-urgent: #b42318; --t-high: #c4550b; --t-medium: #946200; --t-low: #52606d;
  --t-warn-bg: #fff6e0; --t-warn-border: #f0d48a; --t-bad-bg: #fdecea; --t-bad-border: #f3b8b2;
  --t-good-bg: #eaf6ec; --t-good-border: #b5ddbd;
  --t-radius: 8px; --t-shadow: 0 1px 2px rgba(16, 24, 40, .06);
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --t-bg: #121418; --t-surface: #1b1e24; --t-sunken: #16191e; --t-border: #2c313a;
    --t-text: #e6e8eb; --t-muted: #a1a8b3; --t-faint: #737b87; --t-accent: #7ea6ff;
    --t-agent: #1a2233; --t-agent-border: #2d3d5e; --t-on-accent: #111111;
    --t-urgent: #ff8a80; --t-high: #ffb074; --t-medium: #e6c15c; --t-low: #a7b4c2;
    --t-warn-bg: #2d2511; --t-warn-border: #5c4a17; --t-bad-bg: #321715; --t-bad-border: #6b2c26;
    --t-good-bg: #12251a; --t-good-border: #27502f;
    --t-shadow: none;
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0; background: var(--t-bg); color: var(--t-text);
  font: 14px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
a { color: var(--t-accent); text-decoration: none; }
a:hover { text-decoration: underline; }
h1, h2, h3 { margin: 0; line-height: 1.25; }
.t-top {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  padding: 12px 20px; background: var(--t-surface); border-bottom: 1px solid var(--t-border);
}
.t-brand { font-weight: 650; color: var(--t-text); }
.t-sep { color: var(--t-faint); }
.t-spacer { flex: 1; }
.t-who { color: var(--t-muted); display: inline-flex; gap: 8px; align-items: center; }
.t-pill {
  display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; font-weight: 550;
  background: var(--t-sunken); color: var(--t-muted); border: 1px solid var(--t-border); white-space: nowrap;
}
.t-banner { margin: 12px 20px 0; padding: 10px 14px; border-radius: var(--t-radius); border: 1px solid; }
.t-banner--warn { background: var(--t-warn-bg); border-color: var(--t-warn-border); }
.t-banner--refuse { background: var(--t-bad-bg); border-color: var(--t-bad-border); }
.t-main { padding: 16px 20px 32px; }
.t-muted { color: var(--t-muted); }
.t-faint { color: var(--t-faint); }
.t-key { font: 12px/1 ui-monospace, SFMono-Regular, Consolas, monospace; color: var(--t-muted); }

.t-inbox {
  background: var(--t-surface); border: 1px dashed var(--t-border); border-radius: var(--t-radius);
  padding: 12px 14px; margin-bottom: 16px;
}
.t-inbox-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
.t-inbox-head h2 { font-size: 14px; }
.t-inbox-list { list-style: none; margin: 0; padding: 0; display: flex; gap: 10px; overflow-x: auto; padding-bottom: 2px; }
.t-inbox-list > li { flex: 0 0 260px; }

.t-board { display: flex; gap: 12px; overflow-x: auto; align-items: flex-start; padding-bottom: 8px; }
.t-col { flex: 0 0 272px; background: var(--t-sunken); border: 1px solid var(--t-border); border-radius: var(--t-radius); }
.t-col-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px 6px; }
.t-col-head h2 { font-size: 13px; font-weight: 650; }
.t-count { color: var(--t-faint); font-size: 12px; }
.t-cards { list-style: none; margin: 0; padding: 4px 8px 8px; display: flex; flex-direction: column; gap: 8px; }
.t-col-empty { padding: 4px 12px 12px; color: var(--t-faint); font-size: 13px; }
.t-col-more { padding: 0 12px 10px; color: var(--t-faint); font-size: 12px; }

.t-card {
  display: block; background: var(--t-surface); border: 1px solid var(--t-border); border-radius: var(--t-radius);
  padding: 9px 11px; color: var(--t-text); box-shadow: var(--t-shadow);
}
a.t-card:hover { text-decoration: none; border-color: var(--t-accent); }
.t-card-top { display: flex; justify-content: space-between; gap: 8px; align-items: center; margin-bottom: 3px; }
.t-card-title { font-weight: 520; overflow-wrap: anywhere; }
.t-card-meta { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 7px; font-size: 12px; color: var(--t-muted); }
.t-overdue { color: var(--t-urgent); }
.t-prio { font-size: 11px; font-weight: 650; text-transform: uppercase; letter-spacing: .03em; }
.t-prio--urgent { color: var(--t-urgent); } .t-prio--high { color: var(--t-high); }
.t-prio--medium { color: var(--t-medium); } .t-prio--low { color: var(--t-low); }
.t-prio--other { color: var(--t-muted); }
.t-label { font-size: 11px; padding: 0 7px; border-radius: 999px; border: 1px solid var(--t-border); background: var(--t-sunken); color: var(--t-muted); }
/* The deployment badge: derived from the releases a task is in, never stored. */
.t-dep {
  display: inline-block; font-size: 11px; font-weight: 600; padding: 0 8px; border-radius: 999px;
  background: var(--t-good-bg); border: 1px solid var(--t-good-border); color: var(--t-text); white-space: nowrap;
}
.t-release {
  display: flex; gap: 8px; align-items: center; flex-wrap: wrap;
  background: var(--t-surface); border: 1px solid var(--t-border); border-radius: var(--t-radius); padding: 8px 12px;
}

.t-empty {
  background: var(--t-surface); border: 1px solid var(--t-border); border-radius: var(--t-radius);
  padding: 18px 20px; margin-bottom: 16px; max-width: 720px;
}
.t-empty h2 { font-size: 16px; margin-bottom: 6px; }
.t-empty p { margin: 6px 0 0; color: var(--t-muted); }
.t-foot { margin-top: 20px; color: var(--t-faint); font-size: 12px; max-width: 760px; }

.t-task { max-width: 860px; }
.t-back { margin-bottom: 12px; font-size: 13px; }
.t-task-head { margin-bottom: 12px; }
.t-task-head h1 { font-size: 22px; margin-top: 4px; overflow-wrap: anywhere; }
.t-meta {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 10px 18px; margin: 0 0 20px;
  background: var(--t-surface); border: 1px solid var(--t-border); border-radius: var(--t-radius); padding: 12px 14px;
}
.t-meta dt { font-size: 11px; color: var(--t-faint); text-transform: uppercase; letter-spacing: .04em; }
.t-meta dd { margin: 2px 0 0; display: flex; flex-wrap: wrap; gap: 4px; }
.t-section { margin: 22px 0; }
.t-section h2 { font-size: 14px; margin-bottom: 8px; }
.t-prose { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--t-surface); border: 1px solid var(--t-border); border-radius: var(--t-radius); padding: 12px 14px; }
.t-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.t-comment { background: var(--t-surface); border: 1px solid var(--t-border); border-radius: var(--t-radius); padding: 10px 14px; }
.t-comment--agent { background: var(--t-agent); border-color: var(--t-agent-border); }
.t-comment--reply { margin-left: 28px; }
.t-comment-head { display: flex; gap: 8px; align-items: baseline; font-size: 12px; color: var(--t-muted); margin-bottom: 4px; }
.t-comment-head strong { color: var(--t-text); font-size: 13px; }
.t-comment-body { white-space: pre-wrap; overflow-wrap: anywhere; }
.t-history { list-style: none; margin: 0; padding: 0 0 0 14px; border-left: 2px solid var(--t-border); }
.t-history li { padding: 3px 0; color: var(--t-muted); font-size: 13px; }
.t-history strong { color: var(--t-text); font-weight: 560; }
.t-problem { max-width: 640px; background: var(--t-surface); border: 1px solid var(--t-border); border-radius: var(--t-radius); padding: 20px 22px; }
.t-problem h1 { font-size: 18px; margin-bottom: 8px; }

.t-logo { height: 22px; width: auto; display: block; }
.t-logo--dark { display: none; }
@media (prefers-color-scheme: dark) {
  .t-logo--light { display: none; }
  .t-logo--dark { display: block; }
}
.t-back { color: var(--t-muted); font-size: 13px; }
.t-notice { margin: 12px 20px 0; padding: 10px 14px; border-radius: var(--t-radius); border: 1px solid; }
.t-notice--ok { background: var(--t-good-bg); border-color: var(--t-good-border); }
.t-notice--warn { background: var(--t-warn-bg); border-color: var(--t-warn-border); }

/* Forms: the six things a person may do. Everything else is read-only, and says so. */
.t-form { display: flex; flex-direction: column; gap: 8px; max-width: 640px; }
.t-form label { font-size: 12px; color: var(--t-muted); font-weight: 550; }
.t-form input[type=text], .t-form textarea {
  font: inherit; width: 100%; padding: 8px 10px; color: var(--t-text); background: var(--t-surface);
  border: 1px solid var(--t-border); border-radius: var(--t-radius);
}
.t-form textarea { min-height: 76px; resize: vertical; }
.t-form input[type=text]:focus, .t-form textarea:focus { outline: 2px solid var(--t-accent); outline-offset: 1px; }
.t-file { background: var(--t-surface); border: 1px solid var(--t-border); border-radius: var(--t-radius); padding: 10px 14px; margin-bottom: 16px; }
.t-file summary { cursor: pointer; font-weight: 550; }
.t-file[open] summary { margin-bottom: 10px; }
.t-btn {
  font: inherit; font-weight: 550; cursor: pointer; padding: 7px 14px; border-radius: var(--t-radius);
  border: 1px solid var(--t-border); background: var(--t-surface); color: var(--t-text);
}
.t-btn:hover { border-color: var(--t-accent); }
.t-btn:disabled { opacity: .55; cursor: default; }
.t-btn--primary { background: var(--t-accent); border-color: var(--t-accent); color: var(--t-on-accent); }
.t-btn--small { padding: 3px 10px; font-size: 12px; font-weight: 500; color: var(--t-muted); }
.t-btn--row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.t-acts { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: 0 0 18px; }
.t-attach {
  display: flex; gap: 10px; align-items: center; flex-wrap: wrap;
  background: var(--t-surface); border: 1px solid var(--t-border); border-radius: var(--t-radius); padding: 8px 12px;
}
.t-attach > a { overflow-wrap: anywhere; }
.t-attach > .t-faint { flex: 1; font-size: 12px; }
.t-form input[type=file] {
  font: inherit; max-width: 100%; padding: 8px 10px; color: var(--t-text); background: var(--t-surface);
  border: 1px solid var(--t-border); border-radius: var(--t-radius);
}
.t-form input[type=file]:focus { outline: 2px solid var(--t-accent); outline-offset: 1px; }
.t-hint { color: var(--t-muted); font-size: 13px; margin: 6px 0 0; max-width: 640px; }

@media (max-width: 640px) {
  .t-top, .t-main { padding-left: 16px; padding-right: 16px; }
  .t-banner { margin-left: 16px; margin-right: 16px; }
  .t-col { flex-basis: 84vw; }
}
""";
}

/// <summary>
/// The board's only JavaScript. It is inlined for the same reason the stylesheet
/// is, and nothing depends on it: the six actions are ordinary form posts, so a
/// host app with a strict content security policy loses the polling and the
/// confirmation and keeps a working board.
///
/// Polling rather than SignalR - a handful of viewers does not justify a socket -
/// and it never reloads a page somebody is typing on, because losing a
/// half-written comment is worse than seeing a stale card.
/// </summary>
public static class TroutScript
{
    public static string For(int pollSeconds) => """
(function () {
  var poll = __POLL__ * 1000;

  // The notice in the query string has been read by now; take it out of the
  // address bar so a reload does not repeat it.
  try {
    var url = new URL(location.href);
    if (url.searchParams.has('n')) {
      url.searchParams.delete('n');
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
  } catch (e) { /* older browser: the banner just survives a reload */ }

  document.addEventListener('submit', function (e) {
    var form = e.target;
    // The button asks, not the form: several actions share the comment form, and
    // only cancelling needs asking about.
    var asked = (e.submitter && e.submitter.dataset.confirm) || (form.dataset && form.dataset.confirm);
    if (asked && !window.confirm(asked)) {
      e.preventDefault();
      return;
    }
    // One post per click: the actions are not idempotent from the page's side.
    setTimeout(function () {
      var buttons = form.querySelectorAll('button[type=submit], button:not([type])');
      for (var i = 0; i < buttons.length; i++) buttons[i].disabled = true;
    }, 0);
  });

  if (!poll) return;
  var due = Date.now() + poll;
  function typing() {
    var el = document.activeElement;
    if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) return true;
    var fields = document.querySelectorAll('textarea, input[type=text]');
    for (var i = 0; i < fields.length; i++) if (fields[i].value.trim() !== '') return true;
    // A file chosen but not yet attached is as easy to lose to a reload as a
    // half-written comment, and as annoying to redo.
    var files = document.querySelectorAll('input[type=file]');
    for (var j = 0; j < files.length; j++) if (files[j].files && files[j].files.length) return true;
    return false;
  }
  setInterval(function () {
    if (Date.now() < due) return;
    if (document.visibilityState !== 'visible' || typing()) { due = Date.now() + poll; return; }
    location.reload();
  }, 2000);
})();
""".Replace("__POLL__", Math.Max(0, pollSeconds).ToString(System.Globalization.CultureInfo.InvariantCulture));
}
