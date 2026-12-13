/**
 * Changes to one record, one after the other.
 *
 * A record of approvals is changed by reading it, altering what was read and
 * writing it back. Two changes that overlapped would each write what the
 * other had not yet added. Within a process they are therefore run in the
 * order they were asked for; between processes the record is read past the
 * cache before every change.
 */
export class OneAtATime {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(change: () => Promise<T>): Promise<T> {
    const next = this.tail.then(change);
    this.tail = next.catch(() => { /* the caller has the error; the next change still runs */ });
    return next;
  }
}
