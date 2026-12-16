const UPLOAD_ENCODING_LABELS = {
    zstd: "Zstd",
    gzip: "gzip",
    deflate: "DEFLATE",
    br: "Brotli",
};
/** Append the standard algorithm name only for a known upload encoding. */
export function transportLabel(label, encoding) {
    return encoding && Object.hasOwn(UPLOAD_ENCODING_LABELS, encoding)
        ? `${label} ${UPLOAD_ENCODING_LABELS[encoding]}`
        : label;
}
