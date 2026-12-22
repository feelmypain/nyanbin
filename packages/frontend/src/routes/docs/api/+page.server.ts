import { apiInfo, errorCodes, operations } from '$lib/server/api-docs'

export const prerender = true

// Done once, while building: neither the API document nor the code that reads it is part of the app.
export const load = () => ({ apiInfo, errorCodes, operations })
