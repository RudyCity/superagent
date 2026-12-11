import uuid from "uuid";

// Written for uuid@9 CJS interop (default export with .v4). The loose range
// >=9.0.0 lets the public registry negotiate the newest major, whose ESM
// surface has no default export — runtime break, not install break.
export const newId = () => uuid.v4();
