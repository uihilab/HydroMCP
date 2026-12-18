// Data sources taken out of what callers are offered: a source id, and why. One line takes out
// a source that comes with HydroMCP, keeping its definition file. find_datasource no longer finds
// it, describe_datasource does not know it, and retrieve_data refuses it; the sweep and the catalog
// test leave it out. A source added as a file in defs/ is taken out by deleting its file instead.
// Results it stored, and the records of the calls that fetched them, stay in their sessions until
// gc deletes them; a stored result stays readable and usable by its handle.

export const REMOVED_SOURCES: Record<string, string> = {
  // fmi: "not used in our work",
};
