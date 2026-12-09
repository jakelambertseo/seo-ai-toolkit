// Stands in for mammoth in the Worker bundle (see "alias" in wrangler.jsonc).
// brand-voice.mjs already refuses .docx files in hosted mode; this is the second line of defence.
const unavailable = () => { throw new Error('Word (.docx) guides cannot be read in the hosted version. Save the guide as a PDF or a text file and upload that.'); };
export default { extractRawText: unavailable };
