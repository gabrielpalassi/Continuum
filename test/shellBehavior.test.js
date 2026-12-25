// SPDX-License-Identifier: GPL-3.0-or-later

import {expect, mock, test} from 'bun:test';
import * as ShellState from '../src/shellState.js';

mock.module('gi://Meta', () => ({
    default: {GrabOp: {RESIZING_E: 9}},
}));
mock.module('gi://GLib', () => ({default: {get_monotonic_time: () => 1000}}));
mock.module('gi://St', () => ({default: {}}));
mock.module('gi://Clutter', () => ({default: {}}));
mock.module('gi://GObject', () => ({default: {}}));
mock.module('gi://Mtk', () => ({
    default: {
        Rectangle: class {
            constructor(rect) {
                Object.assign(this, rect);
            }
        },
    },
}));
mock.module('resource:///org/gnome/shell/ui/main.js', () => ({}));
mock.module('../src/miniature.js', () => ({getMiniatureSize: () => null, placeMiniatureAt() {}}));

const {EdgeTilingManager} = await import('../src/edgeTiling.js');
const {TilingManager} = await import('../src/tiling.js');
const {ResizeHandler} = await import('../src/resizeHandler.js');
const {WindowHandler} = await import('../src/windowHandler.js');

test('a tile request for a removed workspace never queries its native index', () => {
    const removed = {
        index() {
            throw new Error('removed workspace');
        },
    };
    global.workspace_manager = {get_n_workspaces: () => 0};
    try {
        expect(new TilingManager().tileWorkspaceWindows(removed, null, 0, false)).toEqual({
            overflow: false,
            layout: null,
        });
    } finally {
        delete global.workspace_manager;
    }
});

test('decorated window bounds use frame dimensions and respect learned minimums', () => {
    const window = {
        window_type: 0,
        get_min_size: () => [true, 440, 340],
        get_max_size: () => [true, 840, 640],
        client_rect_to_frame_rect: rect => ({width: rect.width - 40, height: rect.height - 40}),
    };
    ShellState.set(window, 'actualMinHeight', 320);
    const manager = new TilingManager();
    expect(manager.getWindowMinimumSize(window)).toEqual({width: 400, height: 320});
    expect(manager.getWindowMaximumSize(window)).toEqual({width: 800, height: 600});
    const edge = new EdgeTilingManager();
    edge.setTilingManager(manager);
    expect(edge.isEdgeTileable(window, {width: 800, height: 600})).toBe(true);
    expect(edge.isEdgeTileable(window, {width: 801, height: 600})).toBe(false);
});

test.each([
    ['right', 0, [2, 1, 3]],
    ['left', 2, [1, 3, 2]],
    ['down', 0, [2, 1, 3]],
    ['up', 2, [1, 3, 2]],
])('a swap %s stops in the middle of three windows', (direction, index, expected) => {
    const manager = new TilingManager();
    const vertical = direction === 'up' || direction === 'down';
    const windows = [1, 2, 3].map(id => ({
        get_id: () => id,
        get_monitor: () => 0,
        get_frame_rect: () => ({
            x: vertical ? 50 : (id - 1) * 308 + 42,
            y: vertical ? (id - 1) * 308 + 42 : 50,
            width: 300,
            height: 300,
        }),
    }));
    manager.setWindowingManager({
        getMonitorWorkspaceWindows: () => windows,
        isExcluded: () => false,
        isMaximizedOrFullscreen: () => false,
    });
    const workspace = {
        get_work_area_for_monitor: () => ({
            x: 0,
            y: 0,
            width: vertical ? 400 : 1000,
            height: vertical ? 1000 : 400,
        }),
    };
    expect(manager.bestRecomposition(workspace, 0, windows[index], direction)?.order).toEqual(
        expected
    );
});

test('an edge click leaves a pending resize intact and does not retile', () => {
    const tile = mock();
    const animate = mock();
    const resize = new ResizeHandler({
        animationsManager: {setResizingWindow: animate},
        edgeTilingManager: {getWindowState: () => null},
        tilingManager: {
            savePreferredSize() {},
            invalidateLayoutCache() {},
            tileWorkspaceWindows: tile,
        },
    });
    const window = {
        get_id: () => 1,
        get_frame_rect: () => ({width: 400, height: 300}),
        get_workspace: () => ({}),
        get_monitor: () => 0,
    };
    const target = {width: 350, height: 300};
    ShellState.set(window, 'targetSmartResizeSize', target);
    resize.onResizeBegin(window, 9);
    resize.onResizeEnd(window, 9, false);
    expect(ShellState.get(window, 'targetSmartResizeSize')).toEqual(target);
    expect(tile).not.toHaveBeenCalled();
    expect(animate).toHaveBeenLastCalledWith(null);
});

test('successive moves resettle each source workspace, even during a workspace-less transition', () => {
    const tiled = [];
    const workspaces = [0, 1, 2].map(index => ({index: () => index}));
    global.workspace_manager = {
        get_n_workspaces: () => workspaces.length,
        get_workspace_by_index: i => workspaces[i],
    };
    const handler = new WindowHandler({
        animationsManager: {setMembershipChangeBounce() {}},
        timeoutRegistry: {add: (_, run) => run()},
        windowingManager: {
            invalidateWindowsCache() {},
            isRelated: () => true,
            isExcluded: () => false,
            getMonitorWorkspaceWindows: () => [{get_id: () => 2}],
        },
        edgeTilingManager: {isEdgeTiled: () => false},
        tilingManager: {
            tileWorkspaceWindows: ws => tiled.push(ws.index()),
            getUsableWorkArea: () => ({}),
            tryRestoreWindowSizes: () => false,
        },
    });
    const window = {
        get_id: () => 1,
        get_workspace: () => null,
        get_monitor: () => 0,
        get_compositor_private: () => ({is_destroyed: () => false}),
        get_frame_rect: () => ({width: 300, height: 300}),
    };
    try {
        handler.onWindowRemoved(workspaces[0], window);
        expect(tiled).toEqual([0]);
        window.get_workspace = () => workspaces[2];
        handler.onWindowRemoved(workspaces[1], window);
        expect(tiled).toEqual([0, 1]);
        handler.onWindowRemoved(workspaces[1], window);
        expect(tiled).toEqual([0, 1]);
    } finally {
        delete global.workspace_manager;
    }
});

test.each([true, false])('resize ending with excluded=%s releases overflow feedback', excluded => {
    let width = 400;
    const actor = {opacity: 255, is_destroyed: () => false};
    const window = {
        get_id: () => 9,
        get_workspace: () => ({get_work_area_for_monitor: () => ({width: 1000, height: 600})}),
        get_monitor: () => 0,
        get_frame_rect: () => ({width, height: 300}),
        get_compositor_private: () => actor,
    };
    const animate = mock();
    const tile = mock();
    const resize = new ResizeHandler({
        grabHandler: {currentGrabOp: 0x1001},
        animationsManager: {setResizingWindow: animate},
        edgeTilingManager: {getWindowState: () => null, isEdgeTiled: () => false},
        windowingManager: {
            isExcluded: () => false,
            isRelated: () => true,
            isMaximizedOrFullscreen: () => false,
            getMonitorWorkspaceWindows: () => [window, {}],
        },
        tilingManager: {
            canFitWindow: () => width <= 400,
            tileWorkspaceWindows: tile,
            savePreferredSize() {},
            invalidateLayoutCache() {},
        },
    });
    ShellState.set(window, 'geometryReady', true);
    resize.onResizeBegin(window, 0x1001);
    width = 800;
    resize.onSizeChanged(null, {meta_window: window});
    expect(actor.opacity).toBeLessThan(255);
    if (!excluded) {
        width = 400;
        resize.onSizeChanged(null, {meta_window: window});
    }
    tile.mockClear();
    if (excluded) resize.abandonResize();
    else resize.onResizeEnd(window, 0x1001, false);
    expect(actor.opacity).toBe(255);
    expect(animate).toHaveBeenLastCalledWith(null);
    expect(tile).toHaveBeenCalledTimes(excluded ? 0 : 1);
});
