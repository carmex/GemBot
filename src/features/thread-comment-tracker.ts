/*
 * GemBot: An intelligent Slack assistant with AI capabilities.
 * Copyright (C) 2025 David Lott
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

export const DEFAULT_MIN_CONSECUTIVE_COMMENTS = 3;
export const DEFAULT_MIN_DISTINCT_USERS = 2;
export const DEFAULT_MAX_TRACKED_THREADS = 1000;

export const GEMBOT_THREAD_DISABLED_MESSAGE =
    '🤐 Gembot is now disabled in this thread. Use `!gembot on` to re-enable, or `@mention` me for responses.';
export const GEMBOT_THREAD_ENABLED_MESSAGE = '🤖 Gembot is now enabled in this thread!';
export const AUTO_DISABLE_COMMENT_REASON =
    '🤐 Detected more than 2 consecutive commented-out messages from multiple users — running `!gembot off` automatically.';

/**
 * Builds the canonical thread key used across disabledThreads and ThreadCommentTracker.
 */
export function getThreadKey(channel: string, threadTs: string): string {
    return `${channel}-${threadTs}`;
}

export interface CommentStreakResult {
    count: number;
    distinctUserCount: number;
    shouldAutoDisable: boolean;
}

export interface ThreadCommentTrackerOptions {
    minConsecutiveComments?: number;
    minDistinctUsers?: number;
    maxEntries?: number;
}

/**
 * Tracks consecutive commented-out messages per thread and detects when multiple users
 * have posted enough consecutive comments to auto-disable GemBot in that thread.
 */
export class ThreadCommentTracker {
    private readonly minConsecutiveComments: number;
    private readonly minDistinctUsers: number;
    private readonly maxEntries: number;
    private streaks: Map<string, { count: number; users: Set<string> }> = new Map();

    constructor(options: ThreadCommentTrackerOptions = {}) {
        this.minConsecutiveComments = options.minConsecutiveComments ?? DEFAULT_MIN_CONSECUTIVE_COMMENTS;
        this.minDistinctUsers = options.minDistinctUsers ?? DEFAULT_MIN_DISTINCT_USERS;
        this.maxEntries = options.maxEntries ?? DEFAULT_MAX_TRACKED_THREADS;
    }

    /**
     * Records a commented-out message for a thread/user and returns the updated streak status.
     */
    recordComment(threadKey: string, userId: string): CommentStreakResult {
        if (!threadKey || !userId) {
            return { count: 0, distinctUserCount: 0, shouldAutoDisable: false };
        }

        let entry = this.streaks.get(threadKey);
        if (entry) {
            // Refresh recency ordering
            this.streaks.delete(threadKey);
            this.streaks.set(threadKey, entry);
        } else {
            if (this.streaks.size >= this.maxEntries) {
                const oldestKey = this.streaks.keys().next().value;
                if (oldestKey !== undefined) {
                    this.streaks.delete(oldestKey);
                }
            }
            entry = { count: 0, users: new Set<string>() };
            this.streaks.set(threadKey, entry);
        }

        entry.count += 1;
        entry.users.add(userId);

        const shouldAutoDisable =
            entry.count >= this.minConsecutiveComments && entry.users.size >= this.minDistinctUsers;

        return {
            count: entry.count,
            distinctUserCount: entry.users.size,
            shouldAutoDisable,
        };
    }

    /**
     * Resets any tracked comment streak for the given thread.
     */
    reset(threadKey: string): void {
        this.streaks.delete(threadKey);
    }

    /**
     * Returns a snapshot of the current streak for a thread, or null if none is tracked.
     */
    getStreak(threadKey: string): { count: number; users: string[] } | null {
        const entry = this.streaks.get(threadKey);
        if (!entry) {
            return null;
        }
        return {
            count: entry.count,
            users: Array.from(entry.users),
        };
    }

    /**
     * Clears all tracked thread comment streaks.
     */
    clear(): void {
        this.streaks.clear();
    }
}

export interface ThreadToggleTarget {
    disabledThreads: Set<string>;
    saveDisabledThreads?: () => void;
    threadCommentTracker?: ThreadCommentTracker;
}

/**
 * Disables GemBot in a thread, persisting state and resetting comment streaks before replying.
 */
export async function disableGembotInThread(
    aiHandler: ThreadToggleTarget,
    channel: string,
    threadTs: string,
    say: (arg: { text: string; thread_ts?: string }) => Promise<any>,
    options?: { reason?: string }
): Promise<void> {
    const threadKey = getThreadKey(channel, threadTs);
    aiHandler.disabledThreads.add(threadKey);
    aiHandler.saveDisabledThreads?.();
    aiHandler.threadCommentTracker?.reset(threadKey);

    const text = options?.reason
        ? `${options.reason}\n${GEMBOT_THREAD_DISABLED_MESSAGE}`
        : GEMBOT_THREAD_DISABLED_MESSAGE;

    await say({ text, thread_ts: threadTs });
}

/**
 * Re-enables GemBot in a thread, persisting state and resetting comment streaks before replying.
 */
export async function enableGembotInThread(
    aiHandler: ThreadToggleTarget,
    channel: string,
    threadTs: string,
    say: (arg: { text: string; thread_ts?: string }) => Promise<any>
): Promise<void> {
    const threadKey = getThreadKey(channel, threadTs);
    aiHandler.disabledThreads.delete(threadKey);
    aiHandler.saveDisabledThreads?.();
    aiHandler.threadCommentTracker?.reset(threadKey);

    await say({ text: GEMBOT_THREAD_ENABLED_MESSAGE, thread_ts: threadTs });
}
