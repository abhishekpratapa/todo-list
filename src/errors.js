// The errors the list's rules refuse a change with. Kept apart so that every
// module can name them while the others are still loading.

export class TodoError extends Error {}
export class NotFoundError extends TodoError {}

// A write named the revision it was based on, and the todo has changed since.
export class ConflictError extends TodoError {
  constructor(todo) {
    super(`Todo #${todo.id} has changed since you loaded it (it is now at revision ${todo.rev})`);
    this.current = todo;
  }
}
