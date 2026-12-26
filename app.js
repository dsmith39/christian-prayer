/**
 * app.js
 * -------
 * Main application script for the FaithRequest dashboard (dashboard.html).
 *
 * Architecture overview:
 *   - Pure vanilla JS, no framework. All state lives in the `state` object.
 *   - On load, reads any cached auth/session data from localStorage, then
 *     fetches the full user profile from the backend to hydrate state.
 *   - Every mutation (create/update/delete list or prayer) calls the REST API,
 *     then calls applyUserData() with the returned user object to replace the
 *     entire local state, keeping the UI in sync with the server.
 *   - DOM is re-rendered from scratch on every state change (render()).
 *     Performance is fine at the scale of prayer lists.
 *   - Browser notifications are optional. The app still works with in-app
 *     toast messages if the user denies notification permission.
 *
 * Shared helpers (session/API/escaping in session.js, icons in icons.js,
 * the confirm/edit dialogs in modal.js, theme toggle in theme.js) are all
 * loaded as globals (Session, Icons, Modal) before this file.
 *
 * Key concepts:
 *   state           - Single source of truth for lists, prayers, and auth.
 *   dom             - Cached references to DOM elements (queried once on load).
 *   apiRequest()    - Thin wrapper around Session.apiRequest that supplies the
 *                     current token and clears the session on 401.
 *   applyUserData() - Transforms the server User document into local state shape.
 *   render()        - Reads state and rebuilds the DOM.
 *   loadDashboard() - Fetches server state, showing skeletons while pending and
 *                     a retry state on failure.
 *   init()          - Entry point, called on DOMContentLoaded.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** How often (ms) the alert scheduler runs to check if a prayer reminder is due. */
const ALERT_POLL_INTERVAL_MS = 30_000;
/** How long (ms) the user has to undo a list deletion before it's committed. */
const LIST_DELETE_UNDO_MS = 5_000;
/** How long (ms) a standard toast notification stays visible. */
const TOAST_DURATION_MS = 4_500;

// ---------------------------------------------------------------------------
// Application state
// ---------------------------------------------------------------------------

/**
 * Single source of truth for the entire dashboard.
 *
 * lists[]            - Flat array of prayer list objects (derived from server).
 * prayers[]          - Flat array of prayer request objects (derived from server).
 * selectedListId     - ID of the list currently shown in the prayer panel.
 * pendingListDeletes - Map of listId → undo state for lists queued for deletion.
 * auth.token         - JWT for authenticating API requests.
 * auth.user          - Minimal user profile (id, name, email).
 */
const state = {
  lists: [],
  prayers: [],
  selectedListId: null,
  pendingListDeletes: {},
  auth: {
    token: null,
    user: null,
  },
};

/** Set once the alert-polling interval has started, to avoid starting it twice on retry. */
let alertsStarted = false;

// ---------------------------------------------------------------------------
// DOM element cache
// ---------------------------------------------------------------------------

/**
 * All DOM references are queried once here rather than inside render loops.
 * If a new element is added to dashboard.html, add it here too.
 */
const dom = {
  listForm: document.getElementById("listForm"),
  prayerForm: document.getElementById("prayerForm"),
  listContainer: document.getElementById("listContainer"),
  prayerGrid: document.getElementById("prayerGrid"),
  activeListTitle: document.getElementById("activeListTitle"),
  activeListDescription: document.getElementById("activeListDescription"),
  addPrayerBtn: document.getElementById("addPrayerBtn"),
  requestCount: document.getElementById("requestCount"),
  enableNotificationsBtn: document.getElementById("enableNotificationsBtn"),
  toastRegion: document.getElementById("toastRegion"),
  listName: document.getElementById("listName"),
  listDescription: document.getElementById("listDescription"),
  prayerTitle: document.getElementById("prayerTitle"),
  prayerNotes: document.getElementById("prayerNotes"),
  priority: document.getElementById("priority"),
  alertEnabled: document.getElementById("alertEnabled"),
  alertTime: document.getElementById("alertTime"),
  accountNameText: document.getElementById("accountNameText"),
  accountEmailText: document.getElementById("accountEmailText"),
  authStatus: document.getElementById("authStatus"),
  logoutBtn: document.getElementById("logoutBtn"),
  deleteAccountBtn: document.getElementById("deleteAccountBtn"),
  quickAddFab: document.getElementById("quickAddFab"),
};

// ---------------------------------------------------------------------------
// localStorage persistence
// ---------------------------------------------------------------------------

/**
 * Reads the persisted session from localStorage and seeds `state` with it.
 * Only restores selectedListId and auth — lists and prayers always come from
 * the server on each load.
 */
function loadState() {
  const stored = Session.readStoredState();
  state.selectedListId = stored.selectedListId;
  state.auth.token = stored.auth.token;
  state.auth.user = stored.auth.user;
}

/**
 * True while the stored session is still the one this tab signed in with. It
 * stops being true when the session ends here, or another tab logs out, deletes
 * the account, or signs in.
 */
function sessionIsCurrent() {
  return Boolean(state.auth.token) && Session.readStoredState().auth.token === state.auth.token;
}

/**
 * Writes the minimal session fields to localStorage.
 * Called after every mutation that changes selectedListId or auth.
 * A tab holding an ended session writes nothing, so it can't bring it back.
 */
function saveState() {
  if (!sessionIsCurrent()) {
    return;
  }

  Session.saveSession({
    selectedListId: state.selectedListId,
    token: state.auth.token,
    user: state.auth.user,
  });
}

/**
 * Takes everything belonging to the account out of memory and off the screen,
 * without touching storage. Also cancels any in-progress list-deletion timers
 * to avoid orphaned state.
 */
function wipeScreen() {
  // Clean up pending deletion timers so they don't fire after logout.
  Object.values(state.pendingListDeletes).forEach((entry) => {
    clearTimeout(entry.timeoutId);
    clearInterval(entry.countdownIntervalId);
    clearTimeout(entry.toastRemoveTimerId);
    entry.toastEl?.remove();
  });

  state.pendingListDeletes = {};
  state.auth.token = null;
  state.auth.user = null;
  state.lists = [];
  state.prayers = [];
  state.selectedListId = null;

  // Leaving a page doesn't empty it, and Back can bring it back as it was.
  dom.listContainer.replaceChildren();
  dom.prayerGrid.replaceChildren();
  dom.toastRegion.replaceChildren();
  document.querySelectorAll("dialog").forEach((dialog) => dialog.remove());
  dom.listForm.reset();
  dom.prayerForm.reset();
  [
    dom.activeListTitle,
    dom.activeListDescription,
    dom.requestCount,
    dom.accountNameText,
    dom.accountEmailText,
    dom.authStatus,
  ].forEach((element) => {
    element.textContent = "";
  });
}

/**
 * Ends this tab's session: wipes the screen and clears the stored token, unless
 * what's stored now belongs to a newer sign in. Called on logout, on account
 * deletion, and on 401 responses from the API.
 */
function clearSession() {
  const current = sessionIsCurrent();
  wipeScreen();
  if (current) {
    Session.clearStoredSession();
  }
}

/** For a tab whose session ended somewhere else. Writes nothing to storage. */
function leaveEndedSession() {
  wipeScreen();
  window.location.replace("login.html");
}

/** True once the token's own expiry time has passed. The server has the final say. */
function tokenExpired(token) {
  try {
    const claims = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return claims.exp * 1000 <= Date.now();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Auth helpers
// ---------------------------------------------------------------------------

/** Redirects the browser to login.html. */
function redirectToLogin() {
  window.location.href = "login.html";
}

/**
 * Returns true when the in-memory state has a token AND a user ID,
 * indicating the session is at least nominally valid.
 * The actual server-side check happens in hydrateFromServer().
 *
 * @returns {boolean}
 */
function isAuthenticated() {
  return Boolean(state.auth.token && state.auth.user?._id);
}

// ---------------------------------------------------------------------------
// Utility functions
// ---------------------------------------------------------------------------

/**
 * Calculates the Unix timestamp (ms) of the next occurrence of the given
 * "HH:MM" time, relative to `fromDate`. If the time has already passed today,
 * returns tomorrow's occurrence.
 *
 * @param {string} timeValue - "HH:MM" 24-hour time string.
 * @param {Date}   fromDate  - Reference date (default: now).
 * @returns {number|null}    - Timestamp in ms, or null if timeValue is invalid.
 */
function computeNextAlertAt(timeValue, fromDate = new Date()) {
  if (!timeValue || !/^\d{2}:\d{2}$/.test(timeValue)) {
    return null;
  }

  const [hour, minute] = timeValue.split(":").map(Number);
  const next = new Date(fromDate);
  next.setHours(hour, minute, 0, 0);

  // If the computed time is in the past, schedule for tomorrow.
  if (next.getTime() <= fromDate.getTime()) {
    next.setDate(next.getDate() + 1);
  }

  return next.getTime();
}

/**
 * Formats a Unix timestamp as a human-readable short date/time string.
 * Returns "No alert" when the timestamp is falsy.
 *
 * @param {number|null} timestamp
 * @returns {string} e.g. "Mon, 9:00 AM"
 */
function formatDateTime(timestamp) {
  if (!timestamp) {
    return "No alert";
  }

  return new Date(timestamp).toLocaleString([], {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

// ---------------------------------------------------------------------------
// Toast notification system
// ---------------------------------------------------------------------------

/**
 * Displays a temporary toast message in the aria-live toast region.
 * Supports an optional action button (e.g. "Undo") for reversible operations.
 * The auto-dismiss timer pauses while the toast is hovered or focused so a
 * user reading it doesn't have it disappear mid-read.
 *
 * @param {string} message             - Text to display.
 * @param {{ durationMs?, actionText?, onAction? }} options
 *   durationMs  - How long the toast stays visible (default: TOAST_DURATION_MS).
 *   actionText  - Label for the optional action button.
 *   onAction    - Callback invoked when the action button is clicked.
 */
function showToast(message, options = {}) {
  const { durationMs = TOAST_DURATION_MS, actionText = null, onAction = null } = options;
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.tabIndex = -1;

  const messageSpan = document.createElement("span");
  messageSpan.className = "toast-message";
  messageSpan.textContent = message;
  toast.appendChild(messageSpan);

  if (actionText && typeof onAction === "function") {
    const actionButton = document.createElement("button");
    actionButton.type = "button";
    actionButton.className = "toast-action";
    actionButton.textContent = actionText;
    actionButton.addEventListener("click", () => {
      onAction();
      toast.remove();
    });
    toast.appendChild(actionButton);
  }

  dom.toastRegion.appendChild(toast);

  let remaining = durationMs;
  let timerId = null;
  let startedAt = Date.now();

  function start(ms) {
    startedAt = Date.now();
    timerId = setTimeout(() => toast.remove(), ms);
  }

  function pause() {
    if (timerId) {
      clearTimeout(timerId);
      timerId = null;
      remaining -= Date.now() - startedAt;
    }
  }

  function resume() {
    if (!timerId && remaining > 0) {
      start(remaining);
    }
  }

  toast.addEventListener("mouseenter", pause);
  toast.addEventListener("mouseleave", resume);
  toast.addEventListener("focusin", pause);
  toast.addEventListener("focusout", resume);

  start(remaining);
}

// ---------------------------------------------------------------------------
// API layer
// ---------------------------------------------------------------------------

/**
 * Thin wrapper around Session.apiRequest that supplies the current auth
 * token and clears the session (redirecting to login) on a 401 response, or
 * on a 404 that says the account no longer exists.
 *
 * A reply that lands after this tab's session has ended is dropped: it must not
 * draw prayers again or sign out whoever signed in since. The tab leaves and the
 * returned promise never settles. Account deletion handles its own reply.
 *
 * @param {string} path                  - API path relative to the API base URL.
 * @param {{ method?, body?, deletingAccount? }} options
 *   deletingAccount - leaves "User not found" to the caller.
 * @returns {Promise<object>}            - Parsed JSON response body.
 * @throws {Error}                       - On network failure or non-2xx status.
 */
async function apiRequest(path, options = {}) {
  const token = state.auth.token;
  const stale = () => !options.deletingAccount && !sessionIsCurrent();
  const dropReply = () => {
    leaveEndedSession();
    return new Promise(() => {});
  };
  let unauthorized = false;

  try {
    const payload = await Session.apiRequest(path, { ...options, token });
    return stale() ? dropReply() : payload;
  } catch (error) {
    if (stale()) {
      return dropReply();
    }
    if (error.status === 401) {
      unauthorized = true;
      clearSession();
      redirectToLogin();
    }
    const accountGone =
      !options.deletingAccount && error.status === 404 && error.message === "User not found";
    if (accountGone) {
      clearSession();
      Session.removeStoredSession();
      redirectToLogin();
    }
    if (unauthorized || accountGone) {
      throw new Error("Your session expired. Please log in again.");
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// State management
// ---------------------------------------------------------------------------

/**
 * Replaces the entire local lists/prayers state with the data returned by the
 * server after any successful API call. This is the single function that keeps
 * the frontend in sync with the backend.
 *
 * Converts the nested server shape (User → prayerLists[] → prayers[]) into
 * two flat arrays (state.lists and state.prayers) for easier rendering and
 * lookup. Also restores the previously selected list when possible.
 *
 * @param {object} user - The full User document from the API response.
 */
function applyUserData(user) {
  const previousSelected = state.selectedListId;
  const nextLists = [];
  const nextPrayers = [];

  const prayerLists = Array.isArray(user?.prayerLists) ? user.prayerLists : [];

  prayerLists.forEach((list) => {
    const listId = String(list._id);
    const systemKey = typeof list.systemKey === "string" ? list.systemKey : "";
    const isSystem = Boolean(list.isSystem) || systemKey === "uncategorized";

    nextLists.push({
      id: listId,
      name: list.name || "Untitled List",
      description: list.description || "",
      createdAt: new Date(list.createdAt || Date.now()).getTime(),
      isSystem,
      systemKey,
    });

    const prayers = Array.isArray(list.prayers) ? list.prayers : [];
    prayers.forEach((prayer) => {
      const alertEnabled = Boolean(prayer.alertEnabled);
      const answered = Boolean(prayer.answered);
      const alertTime = alertEnabled ? prayer.alertTime || null : null;

      nextPrayers.push({
        id: String(prayer._id),
        listId,
        title: prayer.title || "Untitled Request",
        notes: prayer.notes || "",
        priority: prayer.priority || "normal",
        answered,
        alertEnabled,
        alertTime,
        nextAlertAt:
          alertEnabled && !answered && alertTime ? computeNextAlertAt(alertTime) : null,
      });
    });
  });

  state.lists = nextLists;
  state.prayers = nextPrayers;

  if (previousSelected && nextLists.some((list) => list.id === previousSelected)) {
    state.selectedListId = previousSelected;
  } else {
    state.selectedListId = nextLists[0]?.id || null;
  }

  state.auth.user = {
    _id: String(user._id),
    name: user.name || "",
    email: user.email || "",
  };

  dom.accountNameText.textContent = state.auth.user.name || "-";
  dom.accountEmailText.textContent = state.auth.user.email || "-";
  dom.authStatus.textContent = `Logged in as ${state.auth.user.name} (${state.auth.user.email})`;

  saveState();
}

/**
 * Returns the currently selected list, or null if nothing is selected or the
 * selected list is pending deletion.
 *
 * @returns {object|null}
 */
function getSelectedList() {
  return (
    state.lists.find(
      (list) => list.id === state.selectedListId && !state.pendingListDeletes[list.id]
    ) || null
  );
}

/**
 * Counts active (non-answered) prayer requests in the given list.
 * Used to show the badge count on each list button.
 *
 * @param {string} listId
 * @returns {number}
 */
function getListPrayerCount(listId) {
  return state.prayers.filter((prayer) => prayer.listId === listId && !prayer.answered).length;
}

/**
 * Enables or disables all form inputs and submit buttons.
 * Called with false during async operations to prevent double-submit,
 * and with true after the operation completes.
 *
 * @param {boolean} enabled
 */
function setFormsEnabled(enabled) {
  dom.listName.disabled = !enabled;
  dom.listDescription.disabled = !enabled;
  dom.listForm.querySelector("button[type='submit']").disabled = !enabled;

  dom.prayerTitle.disabled = !enabled;
  dom.prayerNotes.disabled = !enabled;
  dom.priority.disabled = !enabled;
  dom.alertEnabled.disabled = !enabled;
  dom.alertTime.disabled = !enabled;
  dom.addPrayerBtn.disabled = !enabled || !getSelectedList();
}

// ---------------------------------------------------------------------------
// Loading / error states
// ---------------------------------------------------------------------------

/** Renders shimmering placeholder rows/cards while the initial fetch is in flight. */
function renderSkeletons() {
  dom.listContainer.innerHTML = Array.from({ length: 3 })
    .map(() => '<div class="skeleton skeleton-list-row"></div>')
    .join("");
  dom.prayerGrid.innerHTML = Array.from({ length: 4 })
    .map(() => '<div class="skeleton skeleton-card"></div>')
    .join("");
  dom.requestCount.textContent = "Loading...";
}

/** Renders an error state with a retry button when the initial fetch fails. */
function renderLoadError(message) {
  dom.listContainer.innerHTML = "";
  dom.prayerGrid.innerHTML = `
    <div class="empty error-state">
      <p>${Session.escapeHtml(message || "Could not load your account.")}</p>
      <button type="button" id="retryLoadBtn" class="secondary">
        ${Icons.icon("refresh", { size: 14 })} Try again
      </button>
    </div>
  `;
  document.getElementById("retryLoadBtn")?.addEventListener("click", () => {
    loadDashboard();
  });
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Rebuilds the list sidebar from state.lists.
 * System lists show a lock badge and no delete button.
 * Lists pending deletion are hidden until the undo window expires.
 */
function renderLists() {
  dom.listContainer.innerHTML = "";

  const visibleLists = state.lists.filter((list) => !state.pendingListDeletes[list.id]);

  if (visibleLists.length === 0) {
    dom.listContainer.innerHTML =
      '<div class="empty">No lists yet. Create your first prayer list.</div>';
    return;
  }

  visibleLists.forEach((list) => {
    const isLockedList = Boolean(list.isSystem) || list.systemKey === "uncategorized";

    const row = document.createElement("div");
    row.className = "list-item-row";

    const button = document.createElement("button");
    button.type = "button";
    button.className = "list-item";

    if (state.selectedListId === list.id) {
      button.classList.add("active");
    }

    const count = getListPrayerCount(list.id);
    button.innerHTML = `
      <strong>
        ${Session.escapeHtml(list.name)}
        ${
          isLockedList
            ? `<span class="system-lock-badge">${Icons.icon("lock", { size: 12 })} Protected</span>`
            : ""
        }
      </strong>
      <small>${Session.escapeHtml(list.description || "No description")}</small>
      ${isLockedList ? '<small>Default list</small>' : ""}
      <small>${count} active request${count === 1 ? "" : "s"}</small>
    `;

    button.addEventListener("click", () => {
      state.selectedListId = list.id;
      saveState();
      render();
    });

    row.appendChild(button);

    if (!isLockedList) {
      const deleteButton = document.createElement("button");
      deleteButton.type = "button";
      deleteButton.className = "list-delete-btn";
      deleteButton.innerHTML = `${Icons.icon("trash", { size: 14 })} Delete`;
      deleteButton.title = `Delete ${list.name}`;
      deleteButton.addEventListener("click", async () => {
        await queueListDeletion(list.id, list.name);
      });
      row.appendChild(deleteButton);
    }

    dom.listContainer.appendChild(row);
  });
}

/**
 * Returns the ID of the first list that is not pending deletion,
 * used to auto-select a new list when the selected one is queued for delete.
 *
 * @returns {string|null}
 */
function firstVisibleListId() {
  const list = state.lists.find((item) => !state.pendingListDeletes[item.id]);
  return list ? list.id : null;
}

/** Formats the countdown message shown in the delete undo toast. */
function formatDeleteCountdownMessage(listName, secondsLeft) {
  return `"${listName}" will be deleted in ${secondsLeft}s.`;
}

/**
 * Creates and mounts a toast with a live countdown and an Undo button.
 * Returns references to the DOM element and timer IDs so they can be
 * cancelled if the user presses Undo or the page unmounts.
 *
 * @param {string} listId
 * @param {string} listName
 * @param {number} totalSeconds
 * @returns {{ toastEl, countdownIntervalId, toastRemoveTimerId }}
 */
function showDeleteCountdownToast(listId, listName, totalSeconds) {
  const toast = document.createElement("div");
  toast.className = "toast";

  const messageSpan = document.createElement("span");
  messageSpan.className = "toast-message";
  let secondsLeft = totalSeconds;
  messageSpan.textContent = formatDeleteCountdownMessage(listName, secondsLeft);

  const actionButton = document.createElement("button");
  actionButton.type = "button";
  actionButton.className = "toast-action";
  actionButton.textContent = "Undo";
  actionButton.addEventListener("click", () => {
    undoListDeletion(listId);
  });

  toast.appendChild(messageSpan);
  toast.appendChild(actionButton);
  dom.toastRegion.appendChild(toast);

  const countdownIntervalId = setInterval(() => {
    secondsLeft -= 1;
    if (secondsLeft <= 0) {
      clearInterval(countdownIntervalId);
      return;
    }
    messageSpan.textContent = formatDeleteCountdownMessage(listName, secondsLeft);
  }, 1000);

  const toastRemoveTimerId = setTimeout(() => {
    toast.remove();
  }, totalSeconds * 1000 + 300);

  return {
    toastEl: toast,
    countdownIntervalId,
    toastRemoveTimerId,
  };
}

/**
 * Cancels the pending deletion for a list and restores it in the UI.
 * Called when the user clicks the Undo button in the countdown toast.
 *
 * @param {string} listId
 */
function undoListDeletion(listId) {
  const pending = state.pendingListDeletes[listId];
  if (!pending) {
    return;
  }

  clearTimeout(pending.timeoutId);
  clearInterval(pending.countdownIntervalId);
  clearTimeout(pending.toastRemoveTimerId);
  pending.toastEl?.remove();

  delete state.pendingListDeletes[listId];

  if (!state.selectedListId) {
    state.selectedListId = listId;
  }

  render();
  showToast("List deletion canceled.");
}

/**
 * Called when the LIST_DELETE_UNDO_MS window expires.
 * Sends the DELETE request to the server and updates state.
 *
 * @param {string} listId
 * @param {string} listName
 */
async function commitListDeletion(listId, listName) {
  const pending = state.pendingListDeletes[listId];
  if (!pending) {
    return;
  }

  clearInterval(pending.countdownIntervalId);
  clearTimeout(pending.toastRemoveTimerId);
  pending.toastEl?.remove();
  delete state.pendingListDeletes[listId];

  try {
    const payload = await apiRequest(`/users/lists/${encodeURIComponent(listId)}`, {
      method: "DELETE",
    });
    applyUserData(payload.user);
    render();
    showToast(`Deleted \"${listName}\".`);
  } catch (error) {
    showToast(error.message || "Could not delete prayer list.");
    render();
  }
}

/**
 * Begins the soft-delete flow for a prayer list:
 *   1. Confirms with the user via an accessible modal dialog.
 *   2. Marks the list as pending deletion so it disappears from the UI.
 *   3. Starts a LIST_DELETE_UNDO_MS countdown toast with an Undo button.
 *   4. On expiry, calls commitListDeletion() to hit the DELETE API.
 *
 * Prevents duplicate deletion of the same list if already queued.
 * System lists (Uncategorized) are blocked from deletion.
 *
 * @param {string} listId
 * @param {string} listName
 */
async function queueListDeletion(listId, listName) {
  if (state.pendingListDeletes[listId]) {
    return;
  }

  const targetList = state.lists.find((item) => item.id === listId);
  if (targetList && (targetList.isSystem || targetList.systemKey === "uncategorized")) {
    showToast("Uncategorized list cannot be deleted.");
    return;
  }

  const confirmed = await Modal.confirmModal({
    title: "Delete prayer list?",
    body: `Delete the prayer list "${listName}" and all its prayer requests? You'll have ${
      LIST_DELETE_UNDO_MS / 1000
    } seconds to undo this.`,
    confirmText: "Delete",
    danger: true,
  });
  if (!confirmed) {
    return;
  }

  const timeoutId = setTimeout(() => {
    commitListDeletion(listId, listName);
  }, LIST_DELETE_UNDO_MS);

  const toastState = showDeleteCountdownToast(listId, listName, LIST_DELETE_UNDO_MS / 1000);

  state.pendingListDeletes[listId] = {
    listName,
    timeoutId,
    ...toastState,
  };

  if (state.selectedListId === listId) {
    state.selectedListId = firstVisibleListId();
  }

  render();
}

/**
 * Updates the title and description above the prayer grid based on the
 * currently selected list. Shows a prompt when nothing is selected.
 */
function renderPrayerPanelHeader() {
  const selectedList = getSelectedList();
  if (!selectedList) {
    dom.activeListTitle.textContent = "Create your first list";
    dom.activeListDescription.textContent =
      "Use the list form to create a prayer list, then add requests here.";
    return;
  }

  dom.activeListTitle.textContent = selectedList.name;
  dom.activeListDescription.textContent =
    selectedList.description || "Add requests and set daily alerts.";
}

/**
 * Rebuilds the prayer grid for the selected list.
 *
 * Sort order: active prayers (newest first) → answered prayers. Prayers are
 * saved in the order they were added and carry no date, so newest is last saved.
 * Each card renders the title, notes, priority tag, alert info, and
 * action buttons (Mark Answered/Active + Delete) via data attributes.
 * All user-supplied text is passed through Session.escapeHtml() before injection.
 */
function renderPrayers() {
  dom.prayerGrid.innerHTML = "";

  const selectedList = getSelectedList();
  if (!selectedList) {
    dom.requestCount.textContent = "0 active requests";
    dom.prayerGrid.innerHTML =
      '<div class="empty">Create a list to begin tracking prayer requests.</div>';
    return;
  }

  const prayers = state.prayers.filter((item) => item.listId === selectedList.id);
  const activeCount = prayers.filter((item) => !item.answered).length;
  dom.requestCount.textContent = `${activeCount} active request${activeCount === 1 ? "" : "s"}`;

  if (prayers.length === 0) {
    dom.prayerGrid.innerHTML = '<div class="empty">No requests yet. Add one above.</div>';
    return;
  }

  const active = prayers.filter((item) => !item.answered).reverse();
  const answered = prayers.filter((item) => item.answered);

  [...active, ...answered]
    .forEach((item, index) => {
      const card = document.createElement("article");
      card.className = "prayer-card";
      card.style.animationDelay = `${index * 40}ms`;

      const priorityLabel =
        item.priority === "urgent" ? "Urgent" : item.priority === "gentle" ? "Gentle" : "Normal";
      card.innerHTML = `
        <h4>${Session.escapeHtml(item.title)}</h4>
        <p>${Session.escapeHtml(item.notes || "No notes provided.")}</p>
        <div class="tag-row">
          <span class="tag ${item.priority === "urgent" ? "urgent" : ""}">${priorityLabel}</span>
          ${item.answered ? '<span class="tag answered">Answered</span>' : ""}
          <span class="tag">${item.alertEnabled ? `Alert: ${Session.escapeHtml(item.alertTime || "Not set")}` : "Alert off"}</span>
        </div>
        <small>Next reminder: ${Session.escapeHtml(formatDateTime(item.nextAlertAt))}</small>
        <div class="card-actions">
          <button type="button" class="secondary" data-action="toggle" data-id="${item.id}">
            ${Icons.icon(item.answered ? "undo" : "check", { size: 14 })} ${item.answered ? "Mark Active" : "Mark Answered"}
          </button>
          <button type="button" class="warn" data-action="delete" data-id="${item.id}">${Icons.icon("trash", { size: 14 })} Delete</button>
        </div>
      `;

      dom.prayerGrid.appendChild(card);
    });
}

/**
 * Master render function. Re-runs every render sub-function from state.
 * Called after every state mutation.
 */
function render() {
  renderLists();
  renderPrayerPanelHeader();
  renderPrayers();
  updateNotificationButton();
  setFormsEnabled(true);
}

/**
 * Fetches the current user's full profile from GET /api/auth/me and applies
 * it to local state. Called once on init to get authoritative server data.
 */
async function hydrateFromServer() {
  const payload = await apiRequest("/auth/me");
  applyUserData(payload.user);
}

/**
 * Fetches the latest server state and renders it, showing skeleton
 * placeholders while the request is in flight and a retry state on failure.
 * Safe to call again (e.g. from the retry button) without re-registering
 * event listeners or starting a second alert-polling interval.
 */
async function loadDashboard() {
  renderSkeletons();
  dom.authStatus.textContent = "Loading your account...";

  try {
    await hydrateFromServer();
  } catch (error) {
    renderLoadError(error.message);
    showToast(error.message || "Could not load your account.");
    return;
  }

  render();

  if (!alertsStarted) {
    alertsStarted = true;
    processAlerts();
    setInterval(processAlerts, ALERT_POLL_INTERVAL_MS);
  }
}

/** Clears the session and redirects to the login page. */
function logout() {
  clearSession();
  redirectToLogin();
}

/**
 * Deletes the account after a confirmation. The stored session is removed and
 * the success line is queued for the home page only once the server confirms.
 * A "User not found" 404 means the account is already gone. Any other 404
 * (a wrong API address, say) is a failure.
 */
async function deleteAccount() {
  const confirmed = await Modal.confirmModal({
    title: "Delete your account?",
    body: "This deletes your account, including your name, email, sign in details, and all your lists, prayers, and notes, answered ones too. It can't be undone, so if there's anything you want to keep, copy it somewhere first. Backup copies can last up to 35 days before they're gone too.",
    cancelText: "Keep my account",
    confirmText: "Delete my account",
    danger: true,
    focusCancel: true,
  });

  if (!confirmed) {
    return;
  }

  dom.deleteAccountBtn.disabled = true;

  try {
    await apiRequest("/users/me", { method: "DELETE", deletingAccount: true });
  } catch (error) {
    if (!(error.status === 404 && error.message === "User not found")) {
      dom.deleteAccountBtn.disabled = false;
      // Disabling the button dropped keyboard focus to the page body.
      if (document.activeElement === document.body) {
        dom.deleteAccountBtn.focus();
      }
      showToast("We couldn't confirm your account was deleted. Please try again.");
      return;
    }
  }

  // Someone else may have signed in while the request was in flight.
  const stored = Session.readStoredState().auth.token;
  const newerSignIn = Boolean(stored) && stored !== state.auth.token;
  clearSession();
  if (!newerSignIn) {
    Session.removeStoredSession();
  }
  sessionStorage.setItem("faithrequest-account-deleted", "1");
  window.location.href = "index.html";
}

/**
 * Another tab changed the stored session. Leave without writing to storage,
 * which belongs to that tab now. login.html shows the form when signed out and
 * goes to the dashboard when someone has signed in.
 *
 * @param {StorageEvent} event - key is null when all of storage was cleared.
 */
function handleStorageChange(event) {
  if (event.key !== null && event.key !== Session.STORAGE_KEY) {
    return;
  }

  if (!sessionIsCurrent()) {
    leaveEndedSession();
  }
}

/**
 * The page is being left and the browser may keep it for Back or Forward. Hide
 * it, so it can't be painted again before handlePageShow has checked the session.
 */
function handlePageHide() {
  document.documentElement.style.visibility = "hidden";
}

/**
 * Back or Forward restored the page from memory without running init() again.
 * Show it only if its session is still the one signed in.
 *
 * @param {PageTransitionEvent} event
 */
function handlePageShow(event) {
  if (!event.persisted) {
    return;
  }

  // An expired token stays stored: login.html asks the server about it.
  if (!sessionIsCurrent() || tokenExpired(state.auth.token)) {
    leaveEndedSession();
    return;
  }

  document.documentElement.style.visibility = "";
}

// ---------------------------------------------------------------------------
// Form submit handlers
// ---------------------------------------------------------------------------

/**
 * Handles the "Create List" form submission.
 * After creating the list, auto-selects it in the sidebar.
 *
 * @param {SubmitEvent} event
 */
async function createList(event) {
  event.preventDefault();

  const name = dom.listName.value.trim();
  const description = dom.listDescription.value.trim();

  if (!name) {
    return;
  }

  try {
    const payload = await apiRequest("/users/lists", {
      method: "POST",
      body: { name, description },
    });

    const latestList = payload.user?.prayerLists?.[payload.user.prayerLists.length - 1];
    applyUserData(payload.user);

    if (latestList?._id) {
      state.selectedListId = String(latestList._id);
      saveState();
    }

    dom.listForm.reset();
    render();
  } catch (error) {
    showToast(error.message || "Could not create list.");
  }
}

/**
 * Handles the "Add Prayer Request" form submission.
 * Falls back to the Uncategorized list when nothing is selected so the user
 * can always add a prayer even before creating a custom list.
 *
 * @param {SubmitEvent} event
 */
async function createPrayer(event) {
  event.preventDefault();

  const selectedList = getSelectedList();
  const uncategorizedList =
    state.lists.find((list) => list.systemKey === "uncategorized") ||
    state.lists.find((list) => list.isSystem);
  const targetList = selectedList || uncategorizedList;

  if (!targetList) {
    showToast("Could not find your Uncategorized list. Please log out and log in again.");
    return;
  }

  const title = dom.prayerTitle.value.trim();
  const notes = dom.prayerNotes.value.trim();
  const priority = dom.priority.value;
  const alertEnabled = dom.alertEnabled.checked;
  const alertTime = dom.alertTime.value;

  if (!title) {
    return;
  }

  if (alertEnabled && !alertTime) {
    showToast("Choose a daily alert time or disable alerts for this request.");
    return;
  }

  try {
    const payload = await apiRequest(`/users/lists/${encodeURIComponent(targetList.id)}/prayers`, {
      method: "POST",
      body: {
        title,
        notes,
        priority,
        alertEnabled,
        alertTime: alertEnabled ? alertTime : null,
      },
    });

    applyUserData(payload.user);
    state.selectedListId = targetList.id;
    saveState();

    dom.prayerForm.reset();
    dom.alertEnabled.checked = true;
    render();

    if (alertEnabled && "Notification" in window && Notification.permission === "default") {
      showToast("Tip: enable notifications to receive browser alerts.");
    }
  } catch (error) {
    showToast(error.message || "Could not create prayer request.");
  }
}

/**
 * Redrawing the grid drops keyboard focus to the page body. Puts it back on the
 * same card's answered button, and scrolls to it only for keyboard users.
 *
 * @param {string}  prayerId
 * @param {boolean} fromKeyboard
 */
function restoreToggleFocus(prayerId, fromKeyboard) {
  if (document.activeElement !== document.body) {
    return;
  }

  const button = dom.prayerGrid.querySelector(
    `button[data-action="toggle"][data-id="${CSS.escape(prayerId)}"]`
  );
  button?.focus({ preventScroll: !fromKeyboard });
}

/**
 * Event delegation handler for buttons inside the prayer grid.
 * Reads data-action ("toggle" | "delete") and data-id from the clicked button.
 *
 *   toggle - Flips the answered state of the prayer request.
 *   delete - Confirms via an accessible modal, then permanently removes the
 *            prayer request.
 *
 * @param {MouseEvent} event
 */
async function handlePrayerGridClick(event) {
  const button = event.target.closest("button[data-action]");
  if (!button) {
    return;
  }

  const prayerId = button.getAttribute("data-id");
  const action = button.getAttribute("data-action");
  const prayer = state.prayers.find((item) => item.id === prayerId);

  if (!prayer) {
    return;
  }

  if (action === "delete") {
    const confirmed = await Modal.confirmModal({
      title: "Delete this prayer request?",
      body: `This will permanently delete "${prayer.title}".`,
      confirmText: "Delete",
      danger: true,
      focusCancel: true,
    });
    if (!confirmed) {
      return;
    }
  }

  try {
    if (action === "toggle") {
      const payload = await apiRequest(
        `/users/lists/${encodeURIComponent(prayer.listId)}/prayers/${encodeURIComponent(prayer.id)}`,
        {
          method: "PATCH",
          body: { answered: !prayer.answered },
        }
      );
      applyUserData(payload.user);
    }

    if (action === "delete") {
      const payload = await apiRequest(
        `/users/lists/${encodeURIComponent(prayer.listId)}/prayers/${encodeURIComponent(prayer.id)}`,
        {
          method: "DELETE",
        }
      );
      applyUserData(payload.user);
    }

    render();

    if (action === "toggle") {
      // A click made with the keyboard reports no click count.
      restoreToggleFocus(prayer.id, event.detail === 0);
    }
  } catch (error) {
    showToast(error.message || "Could not update prayer request.");
  }
}

// ---------------------------------------------------------------------------
// Browser notification system
// ---------------------------------------------------------------------------

/**
 * Updates the Enable Notifications button text/state based on the current
 * Notification.permission value. Called inside render().
 */
function updateNotificationButton() {
  if (!("Notification" in window)) {
    dom.enableNotificationsBtn.disabled = true;
    dom.enableNotificationsBtn.innerHTML = `${Icons.icon("bell", { size: 14 })} Notifications not supported`;
    return;
  }

  if (Notification.permission === "granted") {
    dom.enableNotificationsBtn.disabled = true;
    dom.enableNotificationsBtn.innerHTML = `${Icons.icon("bell", { size: 14 })} Notifications enabled`;
    return;
  }

  dom.enableNotificationsBtn.disabled = false;
  dom.enableNotificationsBtn.innerHTML = `${Icons.icon("bell", { size: 14 })} Enable Notifications`;
}

/**
 * Requests browser notification permission from the user.
 * Shows a toast regardless of the outcome so the user knows what happened.
 */
async function requestNotificationPermission() {
  if (!("Notification" in window)) {
    showToast("Browser notifications are not supported here.");
    return;
  }

  const permission = await Notification.requestPermission();
  if (permission === "granted") {
    showToast("Browser alerts are enabled.");
  } else {
    showToast("Notifications were not enabled. You can continue with in-app alerts.");
  }

  updateNotificationButton();
}

/**
 * Fires an in-app toast AND a browser notification (if permission granted)
 * for a prayer request whose alert time has passed. Only the toast names the
 * prayer: the notification shows on the lock screen (ADR-0008).
 *
 * @param {object} prayer - A prayer object from state.prayers.
 */
function triggerPrayerAlert(prayer) {
  const list = state.lists.find((item) => item.id === prayer.listId);
  const listName = list ? list.name : "Prayer list";
  const message = `Prayer reminder: ${prayer.title} (${listName})`;

  showToast(message);

  if ("Notification" in window && Notification.permission === "granted") {
    // Most phone browsers throw here, because they want a service worker. The
    // toast has already shown, and a throw would stop the loop in processAlerts.
    try {
      new Notification("FaithRequest Reminder", {
        body: "You have a prayer reminder",
        tag: `prayer-${prayer.id}`,
      });
    } catch {
      // No system notification on this browser.
    }
  }
}

/**
 * Checks all prayers with alertEnabled=true to see if their nextAlertAt
 * timestamp has passed. Fires alerts and reschedules to the next day.
 * Called on an ALERT_POLL_INTERVAL_MS interval by loadDashboard().
 */
function processAlerts() {
  const now = Date.now();

  state.prayers.forEach((prayer) => {
    if (!prayer.alertEnabled || prayer.answered || !prayer.nextAlertAt) {
      return;
    }

    if (prayer.nextAlertAt <= now) {
      triggerPrayerAlert(prayer);
      prayer.nextAlertAt = computeNextAlertAt(prayer.alertTime, new Date(now + 60 * 1000));
    }
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Bootstraps the dashboard:
 *   1. Loads cached session from localStorage.
 *   2. Redirects to login if not authenticated.
 *   3. Attaches all event listeners.
 *   4. Loads the latest data from the server via loadDashboard().
 */
async function init() {
  loadState();

  if (!isAuthenticated()) {
    redirectToLogin();
    return;
  }

  window.addEventListener("storage", handleStorageChange);
  window.addEventListener("pagehide", handlePageHide);
  window.addEventListener("pageshow", handlePageShow);
  dom.listForm.addEventListener("submit", createList);
  dom.prayerForm.addEventListener("submit", createPrayer);
  dom.enableNotificationsBtn.addEventListener("click", requestNotificationPermission);
  dom.prayerGrid.addEventListener("click", handlePrayerGridClick);
  dom.logoutBtn.addEventListener("click", logout);
  dom.deleteAccountBtn?.addEventListener("click", deleteAccount);

  dom.quickAddFab.innerHTML = Icons.icon("plus", { size: 20, label: "Add prayer request" });
  dom.quickAddFab.addEventListener("click", () => {
    const target = getSelectedList() ? dom.prayerTitle : dom.listName;
    target?.scrollIntoView({ behavior: "smooth", block: "center" });
    target?.focus({ preventScroll: true });
  });

  await loadDashboard();
}

init();
