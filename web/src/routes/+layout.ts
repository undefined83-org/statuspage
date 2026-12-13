// Rust distinguishes /admin and /admin/ at the browser gate. Avoid a framework
// redirect before hooks can apply that gate and its exact 302 return_to response.
export const trailingSlash = "ignore";
