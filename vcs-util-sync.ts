/*!
**  VCS -- Worktree Management for Git Version Control System
**  Copyright (c) 2026 Dr. Ralf S. Engelschall <rse@engelschall.com>
**
**  Permission is hereby granted, free of charge, to any person obtaining
**  a copy of this software and associated documentation files (the
**  "Software"), to deal in the Software without restriction, including
**  without limitation the rights to use, copy, modify, merge, publish,
**  distribute, sublicense, and/or sell copies of the Software, and to
**  permit persons to whom the Software is furnished to do so, subject to
**  the following conditions:
**
**  The above copyright notice and this permission notice shall be included
**  in all copies or substantial portions of the Software.
**
**  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
**  EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
**  MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
**  IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
**  CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
**  TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
**  SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/

/*  internal requirements  */
import fs                  from "node:fs"
import path                from "node:path"

/*  external requirements  */
import chalk               from "chalk"

/*  own requirements  */
import {
    info, git, gitOK, exists, quote
} from "./vcs-util-base.js"
import {
    hasUnmerged, operation
} from "./vcs-util-repo.js"
import {
    type Escalation,
    hasMarkers
} from "./vcs-util-conflict.js"
import {
    type Resolution,
    resolveConflicts, resolveAndContinue, report
} from "./vcs-util-resolve.js"

/*  type definitions  */
export type SyncState   = { mode: "rebase" | "stash", stash: string, resolution: Resolution }
export type SyncPending = { mode: "rebase" | "stash", rebasing: boolean, unmerged: string[], stash: string, resolution: Resolution }

/*  rebase a worktree onto its parent branch, resolving conflicts  */
export const rebase = async (dir: string, parent: string, safe: boolean): Promise<Resolution | null> => {
    const result = await git(dir, [ "rebase", "--quiet", parent ], "rebase onto the parent branch")
    if (!result.failed) {
        info(`branch of worktree "${path.basename(dir)}" rebased onto "${parent}"`)
        return null
    }
    if (!(await hasUnmerged(dir))) {
        await git(dir, [ "rebase", "--abort" ], "abort the failed rebase")
        throw new Error(`rebase onto "${parent}" failed: ${(result.stderr || result.stdout).trim()}`)
    }
    const res = await resolveAndContinue(dir, safe)
    if (res.verdict !== "PARTIAL")
        info(`branch of worktree "${path.basename(dir)}" rebased onto "${parent}" (with resolved conflicts)`)
    return res
}

/*  stash uncommitted changes of a worktree (including untracked files), but, for a
    subsequent rebase onto a branch, only if they could actually interfere with it  */
export const stashPush = async (dir: string, message: string, onto = "") => {
    if ((await gitOK(dir, [ "status", "--porcelain", "--untracked-files=normal" ], "check for uncommitted changes")) === "")
        return false
    if (onto !== "" && (await gitOK(dir, [ "status", "--porcelain", "--untracked-files=no" ], "check for uncommitted changes of tracked files")) === "") {
        /*  with untracked files only, a rebase is affected just by untracked files (or their
            leading directories) colliding with files written by it, i.e., files of the target
            branch or of the replayed commits  */
        const list = async (args: string[], what: string) =>
            (await gitOK(dir, [ "-c", "core.quotePath=false", ...args ], what)).split("\n").filter((f) => f !== "")
        const prefixes = (f: string) =>
            f.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"))
        const written = new Set([
            ...(await list([ "ls-tree", "-r", "--name-only", onto ], "list the files of the target branch")),
            ...(await list([ "log", "--name-only", "--format=", `${onto}..HEAD` ], "list the files of the replayed commits"))
        ].flatMap(prefixes))
        const untracked = await list([ "ls-files", "--others", "--exclude-standard" ], "list the untracked files")
        if (!untracked.some((f) => prefixes(f).some((p) => written.has(p))))
            return false
    }
    await gitOK(dir, [ "stash", "push", "--quiet", "--include-untracked", "--message", message ], "stash the uncommitted changes")
    info(`uncommitted changes of worktree "${path.basename(dir)}" stashed`)
    return true
}

/*  restore stashed changes of a worktree, resolving conflicts
    (returns the resolution in case of escalated conflicts only)  */
export const stashPop = async (dir: string, safe: boolean): Promise<Resolution | null> => {
    const result = await git(dir, [ "stash", "pop", "--quiet" ], "restore the stashed changes")
    if (result.failed) {
        if (!(await hasUnmerged(dir)))
            throw new Error(`failed to restore stashed changes of worktree "${path.basename(dir)}" (kept in stash): ` +
                `${(result.stderr || result.stdout).trim()}`)
        const res = await resolveConflicts(dir, safe)
        if (res.verdict === "PARTIAL")
            return res

        /*  unstage restored changes and drop the stash (kept by Git on conflicts)  */
        await gitOK(dir, [ "reset", "--quiet" ], "unstage the restored changes")
        await gitOK(dir, [ "stash", "drop", "--quiet" ], "drop the stash kept on conflicts")
    }
    info(`uncommitted changes of worktree "${path.basename(dir)}" restored`)
    return null
}

/*  determine the file persisting the state of a pending synchronization of a worktree  */
const syncStateFile = async (dir: string) =>
    path.join(await gitOK(dir, [ "rev-parse", "--absolute-git-dir" ], "determine the Git directory of the worktree"), "vcs-sync.json")

/*  persist the state of a pending synchronization of a worktree  */
export const syncStateSave = async (dir: string, state: SyncState) => {
    await fs.promises.writeFile(await syncStateFile(dir), JSON.stringify(state, null, 4) + "\n", "utf8")
}

/*  determine the still open parts of a pending synchronization of a worktree
    (or null, removing its persisted state, if nothing is pending anymore)  */
export const syncPending = async (dir: string): Promise<SyncPending | null> => {
    const file  = await syncStateFile(dir)
    const state = await fs.promises.readFile(file, "utf8").then((data) => JSON.parse(data) as SyncState, () => null)
    if (state === null)
        return null
    const root     = await gitOK(dir, [ "rev-parse", "--show-toplevel" ], "determine the root directory of the worktree")
    const unmerged = (await gitOK(dir, [ "diff", "--name-only", "-z", "--diff-filter=U" ], "list unmerged files"))
        .split("\0").filter((f) => f !== "")
    const escalations: Escalation[] = []
    for (const e of state.resolution.escalations)
        if (unmerged.includes(e.file) || (await hasMarkers(path.join(root, e.file))))
            escalations.push(e)
    const rebasing = state.mode === "rebase" && (await operation(dir)) === "rebase"
    const stashes  = state.stash !== "" ? (await gitOK(dir, [ "stash", "list", "--format=%H" ], "list the stashes")).split("\n") : []
    const index    = stashes.indexOf(state.stash)
    const stash    = index >= 0 ? `stash@{${index}}` : ""
    if (!rebasing && unmerged.length === 0 && escalations.length === 0 && stash === "") {
        await fs.promises.rm(file, { force: true })
        return null
    }
    return { mode: state.mode, rebasing, unmerged, stash, resolution: { ...state.resolution, escalations } }
}

/*  output the still escalated conflicts and hints on the expected next steps
    of a pending synchronization of a worktree (after the rebase or after the
    restoration of the stashed changes)  */
export const syncHint = async (p: SyncPending, message: string) => {
    await report(p.resolution)
    info(message)
    const files = [ ...new Map(p.resolution.escalations.map((e) => [ e.file, e.kind ])) ]
    const list  = files.map(([ file ]) => quote(file)).join(" ")
    const steps: [ string, ...string[] ][] = []
    if (files.length > 0) {
        if (p.rebasing)
            steps.push([ "inspect the changes of the replayed commit", `git show REBASE_HEAD -- ${list}` ])
        else if (p.mode === "stash" && p.stash !== "")
            steps.push([ "inspect the stashed changes", `git diff ${p.stash}^1 ${p.stash} -- ${list}` ])
        for (const [ file, kind ] of files) {
            const f = quote(file)
            if (kind === "modify/delete")
                steps.push([ `keep or delete "${file}"`,
                    `git add -- ${f}  # keep`,
                    `git rm -- ${f}   # delete` ])
            else if (kind === "binary")
                steps.push([ `take one side of "${file}"`,
                    `git checkout --ours -- ${f} && git add -- ${f}    # take ours`,
                    `git checkout --theirs -- ${f} && git add -- ${f}  # take theirs` ])
            else if (kind === "content")
                steps.push([ `edit the conflict markers in "${file}" and stage it`, `git add -- ${f}` ])
            else
                steps.push([ `resolve "${file}" (${kind}) and stage it`, `git add -- ${f}` ])
        }
    }
    const ref = p.stash !== "" && p.stash !== "stash@{0}" ? ` ${p.stash}` : ""
    if (p.mode === "rebase") {
        if (p.rebasing && files.length === 0 && p.unmerged.length > 0)
            steps.push([ "resolve the conflicts of the continued rebase", "vcs resolve" ])
        else if (p.rebasing) {
            steps.push([ "continue the rebase", "git rebase --continue" ])
            steps.push([ "resolve further conflicts of the continued rebase (if any)", "vcs resolve" ])
        }
        if (p.stash !== "")
            steps.push([ "restore the stashed changes", `git stash pop${ref}` ])
    }
    else if (p.stash !== "") {
        steps.push([ "unstage the restored changes", "git reset" ])
        steps.push([ "drop the stash kept on conflicts", `git stash drop${ref}` ])
    }
    if (p.resolution.backupDir !== "" && (await exists(p.resolution.backupDir)))
        steps.push([ "remove the backups", `rm -rf ${quote(p.resolution.backupDir)}` ])
    if (steps.length > 0)
        info("next steps:")
    steps.forEach(([ what, ...cmds ], i) => {
        info(`  ${i + 1}. ${what}:`)
        for (const cmd of cmds)
            info(`     ${chalk.blue(`$ ${cmd}`)}`)
    })
    if (p.rebasing) {
        info("  or abandon the synchronization instead:")
        info(`     ${chalk.blue(`$ git rebase --abort${p.stash !== "" ? ` && git stash pop${ref}` : ""}`)}`)
    }
}

