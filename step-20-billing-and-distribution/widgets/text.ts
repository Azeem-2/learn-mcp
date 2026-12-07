// Removes control and bidirectional-override characters from outsider text; React escapes all HTML markup.
export const safeText = (value: string) => value.replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, " ");
