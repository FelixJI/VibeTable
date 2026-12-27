export function isSessionCommand(method: string | null): boolean {
  return method === "workspace.open" || method === "workspace.switch" || method === "workspace.close";
}

// The host can also replace or restart the session as part of a committed
// workspace operation. Only explicit session commands own failSwitch.
export function mayEndWorkspaceSession(method: string | null): boolean {
  return isSessionCommand(method) || method === "snapshot.import" || method === "snapshot.openAsNewWorkspace"
    || method === "snapshot.applyRestore" || method === "workspace.storage.apply"
    || method === "repository.applyKeyRotation";
}
