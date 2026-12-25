type Server = { query(sql: string): Promise<unknown> };

/**
 * Databases that a test makes for itself. Only one whose `CREATE DATABASE` the server has confirmed is ever
 * removed: after a refusal or a lost answer nobody knows whose database has this name, so it is left alone.
 */
export function disposableDatabases(server: Server, prefix: string) {
  const confirmed: string[] = [];
  const running = new Set<Promise<unknown>>();
  let asked = 0;
  let removing = false;

  return {
    async create(template?: string): Promise<string> {
      if (removing) throw new Error('No new database: the removal has begun');
      const name = `${prefix}_${asked++}_test`;
      const creation = server.query(
        `CREATE DATABASE ${name}${template ? ` TEMPLATE ${template}` : ''}`
      );
      const settled = creation.then(
        () => confirmed.push(name),
        () => {}
      );
      running.add(settled);
      try {
        await creation;
        return name;
      } catch (cause) {
        throw new Error(
          `The creation of database ${name} was not confirmed. If it exists, it is not removed: look at it first`,
          { cause }
        );
      } finally {
        running.delete(settled);
      }
    },

    async removeAll(): Promise<void> {
      removing = true;
      await Promise.all(running);
      const left: string[] = [];
      const causes: unknown[] = [];
      for (const name of confirmed.splice(0)) {
        try {
          await server.query(`DROP DATABASE ${name} WITH (FORCE)`);
        } catch (cause) {
          left.push(name);
          causes.push(cause);
        }
      }
      if (left.length > 0) {
        throw new AggregateError(causes, `Databases of this run may be left: ${left.join(', ')}`);
      }
    },
  };
}
