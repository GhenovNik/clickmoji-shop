type Server = { query(sql: string): Promise<unknown> };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * A role that a test makes for itself, by the rule of `disposableDatabases`: it is ours only after the server has
 * confirmed `CREATE ROLE`. After a refusal or a lost answer it is left alone. Give it its rights in a later
 * statement, and remove it after the databases that hold them.
 */
export function disposableRole(server: Server, name: string) {
  let confirmed: Promise<boolean> | undefined;
  let removing = false;

  return {
    async create(): Promise<string> {
      if (removing) throw new Error('No new role: the removal has begun');
      if (confirmed) throw new Error(`Role ${name} is created once`);
      const creation = server.query(`CREATE ROLE ${name} LOGIN`);
      confirmed = creation.then(
        () => true,
        () => false
      );
      try {
        await creation;
        return name;
      } catch (cause) {
        throw new Error(
          `The creation of role ${name} was not confirmed. If it exists, it is not removed: look at it first`,
          { cause }
        );
      }
    },

    async remove(): Promise<void> {
      if (removing) return;
      removing = true;
      if (!(await confirmed)) return;
      try {
        await server.query(`DROP ROLE ${name}`);
      } catch (cause) {
        throw new Error(`Role ${name} of this run may be left: ${messageOf(cause)}`, { cause });
      }
    },
  };
}

/** Runs every step in this order, also after one has failed, and then reports all failures together. */
export async function cleanUp(steps: Record<string, () => unknown>): Promise<void> {
  const failed: string[] = [];
  const causes: unknown[] = [];
  for (const [name, step] of Object.entries(steps)) {
    try {
      await step();
    } catch (cause) {
      failed.push(`${name}: ${messageOf(cause)}`);
      causes.push(cause);
    }
  }
  if (failed.length > 0) throw new AggregateError(causes, `Cleanup failed. ${failed.join('; ')}`);
}

/** For setup inside the test body: a throwing finally must not replace the original error. */
export async function withCleanup(run: () => Promise<void>, steps: Record<string, () => unknown>) {
  try {
    await run();
  } catch (error) {
    await cleanUp(steps).catch((secondary: unknown) => {
      console.error('Cleanup also failed:', secondary);
    });
    throw error;
  }
  await cleanUp(steps);
}
