/** Who is signed in, so a person's own AI keys are stored under their name. */
let owner = '';

export const setKeyOwner = (userId?: string | null): void => {
  owner = userId || '';
};

/** The signed-in person's storage name, or null when nobody is signed in. */
export const ownedKeyName = (base: string): string | null => (owner ? `${base}:${owner}` : null);
