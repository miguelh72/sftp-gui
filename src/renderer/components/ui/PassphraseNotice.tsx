import { motion } from 'framer-motion'
import { KeyRound } from 'lucide-react'
import type { PassphraseWindowState } from '../../types'

interface Props {
  state: PassphraseWindowState
}

/**
 * Says that a window has opened to unlock an SSH key, and for which key. The passphrase is typed in that window
 * (Git's dialog or ssh-add's console), never in SFTP GUI; this notice only knows the key's path.
 */
export function PassphraseNotice({ state }: Props) {
  const keys = state.keys.join(', ')
  return (
    <motion.div
      initial={{ opacity: 0, y: -6 }}
      animate={{ opacity: 1, y: 0 }}
      role="status"
      className="flex items-start gap-3 rounded-lg border border-primary/30 bg-primary/10 px-4 py-3 text-sm"
    >
      <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
      <span>
        A window has opened to unlock your SSH key: type the passphrase for <span className="font-mono">{keys}</span>{' '}
        there.
      </span>
    </motion.div>
  )
}
