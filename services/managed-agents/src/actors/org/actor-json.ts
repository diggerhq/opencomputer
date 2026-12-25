// JSON of our own writing in a column, typed by what was written.
export type Json<T> = string & { readonly __of?: T };
export const fromJson = <T>(text: Json<T>): T => JSON.parse(text) as T;
