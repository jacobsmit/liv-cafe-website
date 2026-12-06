/**
 * Liv Café & Bistro — publish menus from Google Drive to the website.
 *
 * The chef drops a new PDF into the matching Drive folder, opens the web app,
 * and presses "Update Website". This script finds the newest PDF in each
 * folder and commits it to the site's repository, which triggers the normal
 * deploy.
 *
 * Filenames in Drive don't matter — each folder always publishes to a fixed
 * filename in the repo, so the links on the site can never break.
 *
 * Setup instructions: see README.md in this folder.
 */

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

var REPO_OWNER = 'jacobsmit';
var REPO_NAME = 'liv-cafe-website';
var BRANCH = 'main';
var MENUS_DIR = 'public/menus';

// Paste each Drive folder's ID below. The ID is the long string in the folder's
// URL: https://drive.google.com/drive/folders/THIS_PART_HERE
var MENUS = [
  { label: 'Lunch Menu',  folderId: 'PASTE_LUNCH_FOLDER_ID',  target: 'LIV_Lunch_Menu.pdf' },
  { label: 'Brunch Menu', folderId: 'PASTE_BRUNCH_FOLDER_ID', target: 'LIV_Weekend_Brunch_Menu.pdf' },
  { label: 'Dinner Menu', folderId: 'PASTE_DINNER_FOLDER_ID', target: 'LIV_Dinner_Menu.pdf' },
  { label: 'Canapé Menu', folderId: 'PASTE_CANAPE_FOLDER_ID', target: 'LIV_Canape_Menu.pdf' }
];

// One folder holds up to MAX_SPECIAL_EVENTS PDFs at a time — the newest ones
// are what gets published. Drop in a new PDF to add an event; remove one to
// take it down.
var SPECIAL_EVENTS_FOLDER_ID = 'PASTE_SPECIAL_EVENTS_FOLDER_ID';
var EVENTS_DIR = 'public/events';
var MAX_SPECIAL_EVENTS = 6;

// Regular seatings (lunch, brunch and dinner). The usual days and times are
// part of the website (changed by editing SCHEDULE_PATH, not from this tool).
// The chef can switch seatings off on specific dates, which is saved to
// SEATINGS_OFF_PATH.
var SCHEDULE_PATH = 'src/data/seatings.json';
var SEATINGS_OFF_PATH = 'src/data/seatings-off.json';
var MAX_OFF_DATES = 100;

// Only these Google accounts may use this tool. This only takes effect once
// the deployment's "Execute as" is set to "User accessing the web app" —
// with "Execute as: Me", Apps Script doesn't reliably expose the caller's
// email, so this check would have nothing to check against. See README.md.
var ALLOWED_EMAILS = [
  'PASTE_CHEFS_EMAIL_HERE'
];

/** Throws if the current user isn't in ALLOWED_EMAILS. Call at the top of every function reachable from the page. */
function requireAuthorizedUser() {
  var email = Session.getActiveUser().getEmail();
  if (!email || ALLOWED_EMAILS.indexOf(email) === -1) {
    throw new Error('Not authorized. Signed in as: ' + (email || 'unknown') + '.');
  }
}

// ---------------------------------------------------------------------------
// Web app entry point
// ---------------------------------------------------------------------------

function doGet() {
  requireAuthorizedUser();
  return HtmlService.createHtmlOutputFromFile('Page')
    .setTitle('Liv Café — Publish Menus')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// ---------------------------------------------------------------------------
// Drive helpers
// ---------------------------------------------------------------------------

/** Returns the most recently modified PDF in a folder, or null if there is none. */
function newestPdfIn(folderId) {
  var files = DriveApp.getFolderById(folderId).getFilesByType(MimeType.PDF);
  var newest = null;
  while (files.hasNext()) {
    var file = files.next();
    if (!newest || file.getLastUpdated() > newest.getLastUpdated()) {
      newest = file;
    }
  }
  return newest;
}

/** Returns up to `limit` PDFs in a folder, newest first. */
function newestPdfsIn(folderId, limit) {
  var files = DriveApp.getFolderById(folderId).getFilesByType(MimeType.PDF);
  var all = [];
  while (files.hasNext()) {
    all.push(files.next());
  }
  all.sort(function (a, b) {
    return b.getLastUpdated().getTime() - a.getLastUpdated().getTime();
  });
  return all.slice(0, limit);
}

/** Shown on the page so the chef can confirm the right file is about to publish. */
function getMenuStatus() {
  requireAuthorizedUser();
  return MENUS.map(function (menu) {
    try {
      var file = newestPdfIn(menu.folderId);
      if (!file) {
        return { label: menu.label, ok: false, detail: 'No PDF in this folder yet' };
      }
      return {
        label: menu.label,
        ok: true,
        detail: file.getName() + ' · ' +
          Utilities.formatDate(file.getLastUpdated(), Session.getScriptTimeZone(), 'd MMM yyyy')
      };
    } catch (err) {
      return { label: menu.label, ok: false, detail: 'Folder not found — check the folder ID' };
    }
  });
}

// ---------------------------------------------------------------------------
// GitHub helpers
// ---------------------------------------------------------------------------

function githubRequest(path, options) {
  var token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
  if (!token) {
    throw new Error('GITHUB_TOKEN is not set in Script Properties.');
  }

  var params = options || {};
  params.muteHttpExceptions = true;
  params.headers = {
    Authorization: 'Bearer ' + token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };

  var response = UrlFetchApp.fetch('https://api.github.com' + path, params);
  return { code: response.getResponseCode(), body: response.getContentText() };
}

/**
 * Git identifies file content by the SHA-1 of "blob <length>\0<content>".
 * Computing it here lets us detect an unchanged menu without downloading the
 * existing file from GitHub — so pressing the button twice won't create an
 * empty commit.
 */
function gitBlobSha(bytes) {
  var header = 'blob ' + bytes.length + '\u0000';
  var headerBytes = [];
  for (var i = 0; i < header.length; i++) {
    headerBytes.push(header.charCodeAt(i));
  }
  var digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_1,
    headerBytes.concat(bytes)
  );
  return digest.map(function (byte) {
    return ('0' + (byte & 0xFF).toString(16)).slice(-2);
  }).join('');
}

/** Maps filename -> blob SHA for everything currently in the menus folder. */
function listRepoMenus() {
  var response = githubRequest(
    '/repos/' + REPO_OWNER + '/' + REPO_NAME + '/contents/' + MENUS_DIR + '?ref=' + BRANCH,
    { method: 'get' }
  );

  if (response.code === 404) return {}; // folder doesn't exist yet
  if (response.code !== 200) {
    throw new Error('Could not read the repository (error ' + response.code + ').');
  }

  var map = {};
  JSON.parse(response.body).forEach(function (entry) {
    map[entry.name] = entry.sha;
  });
  return map;
}

/** Maps filename -> blob SHA for everything currently in public/events/. */
function listRepoEventFiles() {
  var response = githubRequest(
    '/repos/' + REPO_OWNER + '/' + REPO_NAME + '/contents/' + EVENTS_DIR + '?ref=' + BRANCH,
    { method: 'get' }
  );

  if (response.code === 404) return {}; // folder doesn't exist yet
  if (response.code !== 200) {
    throw new Error('Could not read the repository (error ' + response.code + ').');
  }

  var map = {};
  JSON.parse(response.body).forEach(function (entry) {
    map[entry.name] = entry.sha;
  });
  return map;
}

/** Reads the currently published events.json, or an empty list if there isn't one yet. */
function fetchPublishedEvents() {
  var response = githubRequest(
    '/repos/' + REPO_OWNER + '/' + REPO_NAME + '/contents/' + EVENTS_DIR + '/events.json?ref=' + BRANCH,
    { method: 'get' }
  );

  if (response.code === 404) return { sha: null, events: [] };
  if (response.code !== 200) {
    throw new Error('Could not read events.json (error ' + response.code + ').');
  }

  var body = JSON.parse(response.body);
  var content = Utilities.newBlob(Utilities.base64Decode(body.content)).getDataAsString();
  return { sha: body.sha, events: JSON.parse(content) };
}

// ---------------------------------------------------------------------------
// Main action
// ---------------------------------------------------------------------------

function publishMenus() {
  requireAuthorizedUser();
  var existing;
  try {
    existing = listRepoMenus();
  } catch (err) {
    return [{ label: 'Website', status: 'error', detail: String(err.message || err) }];
  }

  return MENUS.map(function (menu) {
    try {
      var file = newestPdfIn(menu.folderId);
      if (!file) {
        return { label: menu.label, status: 'error', detail: 'No PDF found in this folder.' };
      }

      var bytes = file.getBlob().getBytes();
      var currentSha = existing[menu.target];

      if (currentSha && currentSha === gitBlobSha(bytes)) {
        return { label: menu.label, status: 'unchanged', detail: 'Already up to date' };
      }

      var payload = {
        message: 'Update ' + menu.label.toLowerCase() + ' from Drive',
        content: Utilities.base64Encode(bytes),
        branch: BRANCH
      };
      if (currentSha) {
        payload.sha = currentSha; // required to overwrite an existing file
      }

      var response = githubRequest(
        '/repos/' + REPO_OWNER + '/' + REPO_NAME + '/contents/' + MENUS_DIR + '/' + menu.target,
        { method: 'put', contentType: 'application/json', payload: JSON.stringify(payload) }
      );

      if (response.code === 200 || response.code === 201) {
        return { label: menu.label, status: 'updated', detail: file.getName() };
      }
      if (response.code === 401 || response.code === 403) {
        return {
          label: menu.label,
          status: 'error',
          detail: 'GitHub refused the access token — it has probably expired.'
        };
      }
      return { label: menu.label, status: 'error', detail: 'GitHub error ' + response.code };
    } catch (err) {
      return { label: menu.label, status: 'error', detail: String(err.message || err) };
    }
  });
}

// ---------------------------------------------------------------------------
// Special Events
// ---------------------------------------------------------------------------

// Optional times per event, stored as sorted 24-hour "HH:MM" strings. For a
// dinner they're seatings; for a takeout event, pickup times. (They keep the
// name `seatings` in events.json so existing events read exactly as before.)
// Page.html enforces the same limits, so the chef hears about them there.
var MAX_SEATINGS = 40;
var SEATING_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

// Optional menu items for a takeout event, which guests choose quantities of.
var MAX_MENU_ITEMS = 30;
var MAX_ITEM_NAME_LENGTH = 80;
var MAX_PRICE = 9999.99;

/**
 * Cleans seating times sent from the page: anything that isn't a real time is
 * dropped, duplicates are removed, and the list is sorted and capped. An event
 * with no seatings just gets an empty list, which leaves it working as before.
 */
function cleanSeatings(raw) {
  if (!Array.isArray(raw)) return [];
  var seen = {};
  var times = [];
  raw.forEach(function (value) {
    var time = String(value).trim().slice(0, 5); // drop seconds if a browser sends them
    if (SEATING_PATTERN.test(time) && !seen[time]) {
      seen[time] = true;
      times.push(time);
    }
  });
  return times.sort().slice(0, MAX_SEATINGS);
}

/**
 * Cleans takeout menu items sent from the page: each needs a name, a name only
 * counts once (the order form uses it as the field name, so two the same would
 * collide in the email), and a price is kept only if it's a sensible amount —
 * otherwise the item is listed without one.
 */
function cleanMenu(raw) {
  if (!Array.isArray(raw)) return [];
  var seen = {};
  var items = [];
  raw.forEach(function (item) {
    if (!item || typeof item !== 'object') return;
    var name = String(item.name || '').replace(/\s+/g, ' ').trim().slice(0, MAX_ITEM_NAME_LENGTH);
    var key = name.toLowerCase();
    if (!name || seen[key]) return;
    seen[key] = true;
    var clean = { name: name };
    if (typeof item.price === 'number' && isFinite(item.price) && item.price >= 0 && item.price <= MAX_PRICE) {
      clean.price = Math.round(item.price * 100) / 100;
    }
    items.push(clean);
  });
  return items.slice(0, MAX_MENU_ITEMS);
}

/**
 * One entry in events.json. `seatings`, `takeout` and `menu` are only written
 * when they're used, so a plain dinner serializes exactly as it did before
 * they existed — which keeps publishSpecialEvents() from committing a change
 * that isn't one.
 */
function publishedEvent(entry, target) {
  var event = { fileId: entry.fileId, name: entry.name, date: entry.date, file: '/events/' + target };
  if (entry.seatings.length) {
    event.seatings = entry.seatings;
  }
  if (entry.takeout) {
    event.takeout = true;
    if (entry.menu.length) {
      event.menu = entry.menu;
    }
  }
  return event;
}

/**
 * Shown on the page: whichever PDFs are currently in the Special Events
 * folder (newest first, up to MAX_SPECIAL_EVENTS), each paired with the
 * name/date last saved for that exact file — matched by Drive file ID, not
 * by position, so editing/removing one event never mixes up another's
 * details.
 */
function getSpecialEventStatus() {
  requireAuthorizedUser();
  var byFileId = {};
  try {
    fetchPublishedEvents().events.forEach(function (e) { byFileId[e.fileId] = e; });
  } catch (err) {
    // If events.json can't be read, just fall back to blank fields below.
  }

  var files = newestPdfsIn(SPECIAL_EVENTS_FOLDER_ID, MAX_SPECIAL_EVENTS);
  return files.map(function (file) {
    var fileId = file.getId();
    var existing = byFileId[fileId];
    return {
      fileId: fileId,
      driveFileName: file.getName(),
      lastModified: Utilities.formatDate(file.getLastUpdated(), Session.getScriptTimeZone(), 'd MMM yyyy'),
      name: existing ? existing.name : '',
      date: existing ? existing.date : '',
      seatings: existing ? cleanSeatings(existing.seatings) : [],
      takeout: existing ? existing.takeout === true : false,
      menu: existing ? cleanMenu(existing.menu) : []
    };
  });
}

/**
 * Publishes the given events (each {fileId, name, date, seatings, takeout, menu})
 * in date order to fixed paths event-1.pdf, event-2.pdf, etc., and rewrites
 * events.json to match. A slot that fails to publish is left out of
 * events.json rather than recorded with the wrong file, so the site never
 * shows a name/date next to the wrong flyer (or a broken link).
 *
 * `entries` comes from the page, so it isn't trusted for *which files* to
 * publish — only for the name/date text attached to each one. The set of
 * fileIds actually eligible to publish is re-derived here from the Drive
 * folder itself, the same way getSpecialEventStatus() does it, so this
 * can never be made to publish a file from outside that folder no matter
 * what a caller passes in.
 *
 * Slots left over from a previous, larger set of events are not deleted —
 * they just become unreferenced once events.json no longer points at them,
 * which is harmless.
 */
function publishSpecialEvents(entries) {
  requireAuthorizedUser();
  var existingFiles;
  try {
    existingFiles = listRepoEventFiles();
  } catch (err) {
    return [{ label: 'Special Events', status: 'error', detail: String(err.message || err) }];
  }

  var allowedFileIds = {};
  newestPdfsIn(SPECIAL_EVENTS_FOLDER_ID, MAX_SPECIAL_EVENTS).forEach(function (file) {
    allowedFileIds[file.getId()] = true;
  });

  var MAX_NAME_LENGTH = 100;
  var DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

  entries = entries
    .filter(function (entry) { return allowedFileIds[entry.fileId]; })
    .filter(function (entry) { return DATE_PATTERN.test(entry.date); })
    .map(function (entry) {
      var takeout = entry.takeout === true;
      return {
        fileId: entry.fileId,
        name: String(entry.name || '').slice(0, MAX_NAME_LENGTH),
        date: entry.date,
        seatings: cleanSeatings(entry.seatings),
        takeout: takeout,
        menu: takeout ? cleanMenu(entry.menu) : []
      };
    })
    // Date order, so the website lists events soonest first.
    .sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; })
    .slice(0, MAX_SPECIAL_EVENTS);

  var results = [];
  var newEventsJson = [];

  entries.forEach(function (entry, i) {
    var label = entry.name || ('Special event ' + (i + 1));
    var target = 'event-' + (i + 1) + '.pdf';

    try {
      var file = DriveApp.getFileById(entry.fileId);
      var bytes = file.getBlob().getBytes();
      var currentSha = existingFiles[target];

      if (currentSha && currentSha === gitBlobSha(bytes)) {
        results.push({ label: label, status: 'unchanged', detail: 'Already up to date' });
        newEventsJson.push(publishedEvent(entry, target));
        return;
      }

      var payload = {
        message: 'Update special event ' + (i + 1) + ' from Drive',
        content: Utilities.base64Encode(bytes),
        branch: BRANCH
      };
      if (currentSha) {
        payload.sha = currentSha;
      }

      var response = githubRequest(
        '/repos/' + REPO_OWNER + '/' + REPO_NAME + '/contents/' + EVENTS_DIR + '/' + target,
        { method: 'put', contentType: 'application/json', payload: JSON.stringify(payload) }
      );

      if (response.code === 200 || response.code === 201) {
        results.push({ label: label, status: 'updated', detail: file.getName() });
        newEventsJson.push(publishedEvent(entry, target));
      } else if (response.code === 401 || response.code === 403) {
        results.push({ label: label, status: 'error', detail: 'GitHub refused the access token — it has probably expired.' });
      } else {
        results.push({ label: label, status: 'error', detail: 'GitHub error ' + response.code });
      }
    } catch (err) {
      results.push({ label: label, status: 'error', detail: String(err.message || err) });
    }
  });

  try {
    var current = fetchPublishedEvents();
    var newContent = JSON.stringify(newEventsJson, null, 2);
    var currentContent = JSON.stringify(current.events, null, 2);

    if (newContent !== currentContent) {
      var jsonPayload = {
        message: 'Update special events list',
        content: Utilities.base64Encode(Utilities.newBlob(newContent).getBytes()),
        branch: BRANCH
      };
      if (current.sha) {
        jsonPayload.sha = current.sha;
      }
      var listResponse = githubRequest(
        '/repos/' + REPO_OWNER + '/' + REPO_NAME + '/contents/' + EVENTS_DIR + '/events.json',
        { method: 'put', contentType: 'application/json', payload: JSON.stringify(jsonPayload) }
      );
      // Names, dates, times and menus are all in this file, so the chef has
      // to hear whether it saved — a change to just those touches no PDF.
      if (listResponse.code === 200 || listResponse.code === 201) {
        results.push({ label: 'Special events list', status: 'updated', detail: 'Names, dates, times and menus saved' });
      } else if (listResponse.code === 401 || listResponse.code === 403) {
        results.push({ label: 'Special events list', status: 'error', detail: 'GitHub refused the access token — it has probably expired.' });
      } else {
        results.push({ label: 'Special events list', status: 'error', detail: 'GitHub error ' + listResponse.code + '. Press Update Website again.' });
      }
    }
  } catch (err) {
    results.push({ label: 'Special events list', status: 'error', detail: String(err.message || err) });
  }

  return results;
}

// ---------------------------------------------------------------------------
// Regular seatings
// ---------------------------------------------------------------------------

var DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Reads a JSON file from the repo: {sha, data}, or {sha: null, data: null} if it isn't there yet. */
function fetchRepoJson(repoPath) {
  var response = githubRequest(
    '/repos/' + REPO_OWNER + '/' + REPO_NAME + '/contents/' + repoPath + '?ref=' + BRANCH,
    { method: 'get' }
  );

  if (response.code === 404) return { sha: null, data: null };
  if (response.code === 401 || response.code === 403) {
    throw new Error('GitHub refused the access token — it has probably expired.');
  }
  if (response.code !== 200) {
    throw new Error('Could not read ' + repoPath + ' (error ' + response.code + ').');
  }

  var body = JSON.parse(response.body);
  var content = Utilities.newBlob(Utilities.base64Decode(body.content)).getDataAsString();
  return { sha: body.sha, data: JSON.parse(content) };
}

/**
 * The website's regular seatings for each day of the week, Sunday first, each
 * day's services earliest first: [[{service: 'Brunch', times: ['09:30', …]}], [], …].
 */
function fetchSchedule() {
  var raw = fetchRepoJson(SCHEDULE_PATH).data;
  if (!Array.isArray(raw)) {
    throw new Error('The website has no seating schedule (' + SCHEDULE_PATH + ').');
  }
  return DAY_NAMES.map(function (name) {
    return raw
      .filter(function (s) { return s && Array.isArray(s.days) && s.days.indexOf(name) !== -1; })
      .map(function (s) { return { service: String(s.service || ''), times: cleanSeatings(s.times) }; })
      .filter(function (s) { return s.times.length > 0; })
      .sort(function (a, b) { return a.times[0] < b.times[0] ? -1 : a.times[0] > b.times[0] ? 1 : 0; });
  });
}

/** Every regular seating on a day of the week (-1 = not a real date: none), in order. */
function timesOn(schedule, day) {
  if (day === -1) return [];
  return [].concat.apply([], schedule[day].map(function (s) { return s.times; })).sort();
}

/** Day of the week for "YYYY-MM-DD" (0 = Sunday), or -1 if it isn't a real date. */
function weekdayOf(dateStr) {
  var p = String(dateStr).split('-').map(Number);
  var d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
  // Date quietly rolls 2026-02-31 into March; a real date survives the round trip.
  if (isNaN(d.getTime()) || d.getUTCFullYear() !== p[0] || d.getUTCMonth() !== p[1] - 1 || d.getUTCDate() !== p[2]) {
    return -1;
  }
  return d.getUTCDay();
}

/**
 * Cleans the chef's switched-off seatings: each entry needs a real date that
 * hasn't passed and that the restaurant is open, and only that day's regular
 * seatings count. A date listed twice is merged, and a date with nothing
 * switched off is dropped — it's just a normal day. Returns [{date, off}] in
 * date order.
 */
function cleanOffChanges(raw, schedule) {
  if (!Array.isArray(raw)) return [];
  var DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
  // A day's grace, so the script's time zone can never drop today's changes early.
  var cutoff = Utilities.formatDate(new Date(Date.now() - 24 * 60 * 60 * 1000), Session.getScriptTimeZone(), 'yyyy-MM-dd');

  var offByDate = {};
  raw.forEach(function (entry) {
    if (!entry || typeof entry !== 'object') return;
    var date = String(entry.date || '');
    if (!DATE_PATTERN.test(date) || date < cutoff) return;
    var times = timesOn(schedule, weekdayOf(date));
    if (!times.length) return;
    var off = offByDate[date] || (offByDate[date] = {});
    (Array.isArray(entry.off) ? entry.off : []).forEach(function (value) {
      var time = String(value).trim().slice(0, 5);
      if (times.indexOf(time) !== -1) off[time] = true;
    });
  });

  return Object.keys(offByDate).sort()
    .map(function (date) {
      return { date: date, off: timesOn(schedule, weekdayOf(date)).filter(function (t) { return offByDate[date][t]; }) };
    })
    .filter(function (entry) { return entry.off.length > 0; })
    .slice(0, MAX_OFF_DATES);
}

/**
 * Shown on the page: the regular seatings for each day of the week, the dates
 * with seatings switched off, and which version of the saved list that was
 * (the page sends it back when publishing).
 */
function getSeatingStatus() {
  requireAuthorizedUser();
  var schedule = fetchSchedule();
  var saved = fetchRepoJson(SEATINGS_OFF_PATH);
  return {
    days: schedule,
    changes: cleanOffChanges(saved.data, schedule),
    version: saved.sha
  };
}

/**
 * Saves the switched-off seatings ([{date, off}]) to the website. `version` is
 * the one getSeatingStatus gave the page. If the list has been saved from
 * somewhere else since, nothing is changed — otherwise a page left open on
 * another device would quietly undo those changes.
 */
function publishSeatings(changes, version) {
  requireAuthorizedUser();
  var label = 'Seatings';
  try {
    var clean = cleanOffChanges(changes, fetchSchedule());
    var current = fetchRepoJson(SEATINGS_OFF_PATH);

    if (current.data !== null && JSON.stringify(current.data) === JSON.stringify(clean)) {
      return [{ label: label, status: 'unchanged', detail: 'Already up to date' }];
    }
    if ((current.sha || null) !== (version || null)) {
      return [{ label: label, status: 'error', detail: 'They were changed on another device or tab after this page was opened, so this change wasn’t saved. The list above now shows the latest — make the change again there.' }];
    }

    var payload = {
      message: 'Update seatings',
      content: Utilities.base64Encode(Utilities.newBlob(JSON.stringify(clean, null, 2) + '\n').getBytes()),
      branch: BRANCH
    };
    if (current.sha) {
      payload.sha = current.sha;
    }

    var response = githubRequest(
      '/repos/' + REPO_OWNER + '/' + REPO_NAME + '/contents/' + SEATINGS_OFF_PATH,
      { method: 'put', contentType: 'application/json', payload: JSON.stringify(payload) }
    );

    if (response.code === 200 || response.code === 201) {
      var detail = !clean.length ? 'No seatings switched off'
        : clean.length === 1 ? '1 date with seatings switched off'
          : clean.length + ' dates with seatings switched off';
      return [{ label: label, status: 'updated', detail: detail }];
    }
    if (response.code === 401 || response.code === 403) {
      return [{ label: label, status: 'error', detail: 'GitHub refused the access token — it has probably expired.' }];
    }
    if (response.code === 409) {
      return [{ label: label, status: 'error', detail: 'They were changed somewhere else at the same moment. Reload this page and try again.' }];
    }
    return [{ label: label, status: 'error', detail: 'GitHub error ' + response.code }];
  } catch (err) {
    return [{ label: label, status: 'error', detail: String(err.message || err) }];
  }
}
