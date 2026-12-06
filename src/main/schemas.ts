import * as z from 'zod'

// --- Primitives ---

export const safePathSchema = z.string().min(1).refine(
  (s) => !/[\x00-\x1f\x7f]/.test(s),
  'path contains control characters'
)

// --- Connection ---

export const connectionConfigSchema = z.object({
  host: z.string().min(1).regex(/^[a-zA-Z0-9._\-:[\]]+$/, 'Invalid hostname characters'),
  port: z.int().min(1).max(65535),
  // No leading '-': sftp would read `-x@host` as an option
  username: z.string().min(1).regex(/^[a-zA-Z0-9._][a-zA-Z0-9._\-]*$/, 'Invalid username characters')
})

export type ConnectionConfig = z.infer<typeof connectionConfigSchema>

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
