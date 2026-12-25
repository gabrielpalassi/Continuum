// SPDX-License-Identifier: GPL-3.0-or-later
// Workspace overview behavior adapted from Foresight Reborn by Gabriel Palassi:
// https://github.com/gabrielpalassi/ForesightReborn
// Based on Foresight by pesader:
// https://github.com/pesader/gnome-shell-extension-foresight

import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WindowManager from 'resource:///org/gnome/shell/ui/windowManager.js';

// Window types that can occupy a workspace
const WORKSPACE_WINDOW_TYPES = [
    Meta.WindowType.NORMAL,
    Meta.WindowType.DIALOG,
    Meta.WindowType.MODAL_DIALOG,
];

export class WorkspaceOverviewManager {
    constructor({workspaceManager, mutterSettings, timeoutRegistry}) {
        this._ownsOverview = false;
        this._workspaceManager = workspaceManager;
        this._mutterSettings = mutterSettings;
        this._timeoutRegistry = timeoutRegistry;
        this._currentWorkspace = this._workspaceManager.get_active_workspace();
        this._windowRemovalGeneration = 0;
        this._workspaceSwitchGeneration = 0;
        this._startupWindows = new Set();
        this._laterIds = new Set();
        this._closeAnimationTimeouts = new Set();
        this._watchStartupWindowsOnCurrentWorkspace();
    }

    _watchStartupWindowsOnCurrentWorkspace() {
        for (const window of this._currentWorkspace.list_windows())
            if (this._isStartupWindow(window)) this._watchStartupWindow(window);
    }

    //
    // Event Handlers
    //

    onWindowAdded(workspace, window) {
        // Ignore windows not on current workspace
        if (workspace !== this._currentWorkspace) return;

        // Watch before checking eligibility. A splash may become a normal
        // window without another window-added event.
        if (this._isStartupWindow(window)) {
            this._watchStartupWindow(window);
            return;
        }

        if (!this._isWorkspaceWindow(window, true)) return;

        // Hide overview when a new window appears (if we activated it)
        if (Main.overview.visible) this._hideOverview();
    }

    onWindowRemoved(workspace, window) {
        // Ignore windows not on current workspace
        if (workspace !== this._currentWorkspace) return;

        // The window can no longer change into a main application window, so
        // disconnect any startup-window property watchers attached to it.
        this._unwatchStartupWindow(window);

        // Ignore invalid or temporary windows
        if (!this._isWorkspaceWindow(window)) return;

        // Use Shell's own exported animation duration. The compositor actor
        // may already be unavailable when window-removed is emitted, so its
        // signals and internal destroying set cannot be relied upon here.
        const generation = ++this._windowRemovalGeneration;
        const animationTime =
            window.get_window_type() === Meta.WindowType.NORMAL
                ? WindowManager.DESTROY_WINDOW_ANIMATION_TIME
                : WindowManager.DIALOG_DESTROY_WINDOW_ANIMATION_TIME;
        this._runAfterDelay(animationTime, () => {
            if (generation !== this._windowRemovalGeneration || !this._workspaceManager) return;

            if (!this._workspaceIsOccupied()) this._showOverview();
        });
    }

    onWorkspaceSwitched() {
        this._windowRemovalGeneration++;

        // Reconnect signals to the new active workspace
        this._unwatchAllStartupWindows();
        this._currentWorkspace = this._workspaceManager.get_active_workspace();
        this._watchStartupWindowsOnCurrentWorkspace();

        // Opening the overview directly from workspace-switched interrupts
        // keyboard and scroll-based navigation. Check on each redraw and react
        // as soon as Shell's workspace animation has completed.
        const generation = ++this._workspaceSwitchGeneration;
        this._checkWorkspaceSwitchComplete(generation);
    }

    onOverviewHidden() {
        this._ownsOverview = false;
    }

    //
    // Helper Methods
    //

    _workspaceIsOccupied() {
        return this._currentWorkspace
            .list_windows()
            .some(window => this._isWorkspaceWindow(window));
    }

    _isAppGridVisible() {
        return Main.overview.dash.showAppsButton.checked;
    }

    _checkWorkspaceSwitchComplete(generation) {
        this._runBeforeRedraw(() => {
            // Ignore callbacks queued by an earlier switch or before disable.
            if (generation !== this._workspaceSwitchGeneration || !this._workspaceManager) return;

            // GNOME Shell does not expose a public workspace-animation
            // completion signal. This internal flag is used only to postpone
            // the check; if it disappears in a future Shell version, this
            // manager safely falls back to checking on the next redraw.
            if (Main.wm._switchInProgress) {
                this._checkWorkspaceSwitchComplete(generation);
                return;
            }

            if (this._workspaceIsOccupied()) {
                if (!this._isAppGridVisible()) this._hideOverview();
            } else {
                this._showOverview();
            }
        });
    }

    _runBeforeRedraw(callback) {
        const laters = global.compositor.get_laters();
        const laterId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._laterIds.delete(laterId);
            callback();
            return false;
        });
        this._laterIds.add(laterId);
    }

    _runAfterDelay(delay, callback) {
        let timeoutId = null;
        timeoutId = this._timeoutRegistry.add(
            delay,
            () => {
                this._closeAnimationTimeouts.delete(timeoutId);
                callback();
            },
            'workspaceOverview_closeAnimation'
        );
        this._closeAnimationTimeouts.add(timeoutId);
    }

    _showOverview() {
        // A delayed close must never claim an overview the user already opened.
        if (Main.overview.visible) return;

        Main.overview.show();
        this._ownsOverview = true;
    }

    _hideOverview() {
        if (this._ownsOverview) Main.overview.hide();
    }

    _isWorkspaceWindow(window, isBeingAdded = false) {
        // Check if window type is valid
        if (!WORKSPACE_WINDOW_TYPES.includes(window.get_window_type())) return false;

        // Skip hidden windows (except when first added, due to shortcut quirk)
        if (!isBeingAdded && window.is_hidden()) return false;

        // GNOME and applications use this standard hint for utility windows,
        // splash screens, and other windows that should not represent an open
        // application in the workspace UI.
        if (window.is_skip_taskbar()) return false;

        // If workspaces are limited to primary monitor, skip secondary monitor windows
        const isWorkspacesOnPrimaryOnly = this._mutterSettings.get_boolean(
            'workspaces-only-on-primary'
        );
        if (isWorkspacesOnPrimaryOnly && !window.is_on_primary_monitor()) return false;

        return true;
    }

    _isStartupWindow(window) {
        const type = window.get_window_type();
        if (type === Meta.WindowType.SPLASHSCREEN) return true;
        return WORKSPACE_WINDOW_TYPES.includes(type) && window.is_skip_taskbar();
    }

    _watchStartupWindow(window) {
        if (this._startupWindows.has(window)) return;

        const recheckWindow = () => {
            if (window.get_workspace() !== this._currentWorkspace) return;
            if (this._isStartupWindow(window)) return;

            this._unwatchStartupWindow(window);
            if (this._isWorkspaceWindow(window, true) && Main.overview.visible)
                this._hideOverview();
        };

        window.connectObject(
            'notify::window-type',
            recheckWindow,
            'notify::skip-taskbar',
            recheckWindow,
            this
        );
        this._startupWindows.add(window);
    }

    _unwatchStartupWindow(window) {
        // Remove every property watcher registered above. This is called when
        // a temporary window becomes a normal window, is removed, leaves the
        // active workspace, or the extension is disabled.
        if (!this._startupWindows.has(window)) return;

        window.disconnectObject(this);
        this._startupWindows.delete(window);
    }

    _unwatchAllStartupWindows() {
        for (const window of [...this._startupWindows]) this._unwatchStartupWindow(window);
    }

    _removeLaters() {
        const laters = global.compositor.get_laters();
        for (const laterId of this._laterIds) laters.remove(laterId);
        this._laterIds.clear();
    }

    _removeCloseAnimationTimeouts() {
        for (const timeoutId of this._closeAnimationTimeouts)
            this._timeoutRegistry.remove(timeoutId);
        this._closeAnimationTimeouts.clear();
    }

    //
    // Lifecycle
    //

    destroy() {
        this._unwatchAllStartupWindows();
        this._removeLaters();
        this._removeCloseAnimationTimeouts();

        this._windowRemovalGeneration++;
        this._workspaceSwitchGeneration++;

        // Clean up all references
        this._ownsOverview = false;
        this._workspaceManager = null;
        this._currentWorkspace = null;
        this._mutterSettings = null;
        this._timeoutRegistry = null;
        this._startupWindows = null;
        this._laterIds = null;
        this._closeAnimationTimeouts = null;
    }
}
