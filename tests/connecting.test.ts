import { describe, expect, it } from 'vitest';
import { connectingFrom } from '../src/storage';

describe('connectingFrom', () => {
    const now = 1_000_000;
    it('keeps a sign-in that is still waiting', () => {
        expect(connectingFrom({ workspace: 'https://acme.zebu.work', until: now + 1, tabId: 7 }, now)).toEqual({ workspace: 'https://acme.zebu.work', until: now + 1, tabId: 7 });
    });
    it('drops one that has run out, so the popup cannot get stuck on "waiting"', () => {
        expect(connectingFrom({ workspace: 'https://acme.zebu.work', until: now }, now)).toBeNull();
    });
    it('ignores anything malformed', () => {
        expect(connectingFrom(null, now)).toBeNull();
        expect(connectingFrom({ until: now + 5 }, now)).toBeNull();
        expect(connectingFrom({ workspace: 'x', until: 'later' }, now)).toBeNull();
        expect(connectingFrom({ workspace: 'x', until: now + 5, tabId: 'a' }, now)).toEqual({ workspace: 'x', until: now + 5 });
    });
});
