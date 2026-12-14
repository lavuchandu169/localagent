// What the Settings "Updates" row shows. In the Microsoft Store build the Store installs updates, so the button would have
// nothing to do: it is hidden and a note says where updates come from. Elsewhere the button works as before.
// Who updates this build: the app itself ("self"), the Microsoft Store ("store"), or nobody ("none": a build run from source).
export type UpdateSource = "self" | "store" | "none";

export function updateUiFor(source: UpdateSource): { showButton: boolean; note: string } {
  if (source === "store") return { showButton: false, note: "Updates come from the Microsoft Store." };
  return { showButton: true, note: "" };
}
