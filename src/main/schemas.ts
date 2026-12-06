import * as z from 'zod'

// --- Primitives ---

export const safePathSchema = z.string().min(1).refine(
  (s) => !/[\x00-\x1f\x7f]/.test(s),
  'path contains control characters'
)

// --- Connection ---

/**
 * A hostname, an IP, or a ~/.ssh/config Host alias (connecting by the alias applies its whole config block). Letters,
 * digits and `. _ - : [ ] + / = ~`, never a leading `-`: always one argv element that sftp cannot read as an option,
 * and characters OpenSSH accepts in a command-line host (it refuses shell metacharacters such as `$` and `,`). `@`
 * would split the target. The renderer has the same pattern (lib/connect-target.ts); a config alias outside it is
 * connected to by its HostName.
 */
export const HOST_RE = /^[a-zA-Z0-9._:[\]+/=~][a-zA-Z0-9._\-:[\]+/=~]*$/
export const hostSchema = z.string().min(1).max(255).regex(HOST_RE, 'Invalid hostname characters')
// null: pass no port, so ~/.ssh/config's Port (or 22) applies; a number is passed as -P and overrides the config
export const portSchema = z.int().min(1).max(65535).nullable()
// No leading '-': sftp would read `-x@host` as an option
export const usernameSchema = z.string().min(1).max(255).regex(/^[a-zA-Z0-9._][a-zA-Z0-9._\-]*$/, 'Invalid username characters')

/**
 * A private key chosen on the connection screen. Here only its shape is checked; main then requires an existing
 * regular file inside the user's ~/.ssh (keys.ts validateKeyPath) before saving or using it. null = default.
 */
export const keyPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((s) => !/[\x00-\x1f\x7f]/.test(s), 'key path contains control characters')
  .refine((s) => /^[a-zA-Z]:[\\/]/.test(s), 'key path must be a full path')
  .nullable()

/** What the renderer asks to connect to. The key is not part of it: main applies the choice saved for the host. */
export const connectionConfigSchema = z.object({
  host: hostSchema,
  port: portSchema,
  username: usernameSchema
})

export type ConnectionRequest = z.infer<typeof connectionConfigSchema>

/** A connection as main runs it: the request plus the key chosen for the host (validated), or null. */
export interface ConnectionConfig extends ConnectionRequest {
  // sftp then runs with -i <key> -o IdentitiesOnly=yes in every session (the host block's IdentityFiles follow)
  identityFile: string | null
}

/** What the connection screen asks about keys for: the target as typed so far (no user yet is fine). */
export const keyQuerySchema = z.object({
  host: hostSchema,
  port: portSchema,
  username: usernameSchema.nullable()
})

// A row's name as the host list shows it: any text without control characters (a row whose name could not be
// connected to must still be hideable)
const rowNameSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((s) => !/[\x00-\x1f\x7f]/.test(s), 'name contains control characters')

/** A host row hidden in the app; it identifies the row as the host list does (source, name, port). */
export const hiddenHostSchema = z.object({
  source: z.enum(['ssh-config', 'known-hosts']),
  name: rowNameSchema,
  hostname: rowNameSchema,
  port: z.int().min(1).max(65535)
})

export type HiddenHost = z.infer<typeof hiddenHostSchema>

// --- Settings ---

export const cancelCleanupSchema = z.enum(['remove-partial', 'remove-all'])

export type CancelCleanup = z.infer<typeof cancelCleanupSchema>

/** The folder holding the sftp to use (and, for an MSYS2/Cygwin build, its agent tools); null = automatic. */
export const opensshDirSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine((s) => !/[\x00-\x1f\x7f]/.test(s), 'OpenSSH folder contains control characters')
  .refine((s) => /^[a-zA-Z]:[\\/]/.test(s), 'OpenSSH folder must be a full path such as C:\\Program Files\\Git\\usr\\bin')
  .nullable()

export const appSettingsSchema = z.object({
  maxConcurrentTransfers: z.int().min(1).max(10),
  cancelCleanup: cancelCleanupSchema,
  opensshDir: opensshDirSchema
})

export type AppSettings = z.infer<typeof appSettingsSchema>

// --- Transfer direction ---

export const directionSchema = z.enum(['upload', 'download'])

export type TransferDirection = z.infer<typeof directionSchema>

// --- Transfer conflict batch ---

export const conflictBatchItemSchema = z.object({
  sourcePath: safePathSchema,
  destDir: safePathSchema,
  filename: z.string().min(1)
})

export const conflictBatchInputSchema = z.array(conflictBatchItemSchema)

// --- Skip files ---

export const skipFilesSchema = z.array(z.string()).optional().nullable().transform(v => v ?? undefined)

// --- Error log ---

export const errorLogContentSchema = z.string().min(1).max(1_000_000)
