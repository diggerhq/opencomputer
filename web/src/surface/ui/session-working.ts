import { createContext, useContext } from 'react'

// Whether the session a SessionView shows is working, for what is drawn in
// its header: its status says so, or its open turn does before the feed's
// session row has caught up.
export const WorkingContext = createContext(false)

export const useWorking = () => useContext(WorkingContext)
