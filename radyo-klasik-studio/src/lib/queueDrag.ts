// Keep library copies distinct from queue reorders, files and text selections.
export const LIBRARY_TRACK = "application/x-radyoklasik-library-track";

export function isLibraryDrag(data: DataTransfer | null) {
  return data?.types.includes(LIBRARY_TRACK) ?? false;
}
