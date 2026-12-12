import React from "react";

// Kept in its own module so the app shell can provide the context without
// statically pulling the whole wizard dialog/panels graph at startup.
export const WizardHeaderRowsContext = React.createContext<((rows: number) => void) | undefined>(undefined);
