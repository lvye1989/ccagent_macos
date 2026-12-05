// The cloud's operator scripts import shared source from the repository root.
// Resolve the package implementation and its types from the cloud install.
declare module "proper-lockfile" {
  const lockfile: typeof import("../../node_modules/@types/proper-lockfile");
  export = lockfile;
}
