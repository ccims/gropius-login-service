/**
 * Runs actions with the same key one after another (within this process).
 */
export class KeyedMutex {
    private readonly tails = new Map<string, Promise<unknown>>();

    async run<T>(key: string, action: () => Promise<T>): Promise<T> {
        const previous = this.tails.get(key) ?? Promise.resolve();
        const current = previous.catch(() => undefined).then(action);
        this.tails.set(key, current);
        try {
            return await current;
        } finally {
            if (this.tails.get(key) === current) {
                this.tails.delete(key);
            }
        }
    }
}
