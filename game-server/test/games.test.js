import { test } from 'node:test';
import assert from 'node:assert/strict';

import { GAMES } from '../src/games.js';

// The lobby stores the game's name on the match record and builds the page
// URL (/games/<name>/) from it, so these names must not drift.
test('every hosted game is found by the name the lobby uses', () => {
    assert.deepEqual(Object.keys(GAMES).sort(), ['starveTheFox', 'ur']);
    for (const [name, entry] of Object.entries(GAMES)) {
        assert.equal(entry.game.name, name);
        assert.ok(entry.idleTimeoutMs > 0 && entry.maxLifetimeMs > 0, `${name} needs both timeouts`);
    }
});
