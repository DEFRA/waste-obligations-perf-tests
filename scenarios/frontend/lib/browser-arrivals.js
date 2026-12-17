// Repeat a fixed sequence so the same organisation gets the same work on
// every runner. Spread the minority account type throughout each cycle.
export function browserRotation(users) {
  const producers = users.filter(user => user.account.type === 'dp')
  const schemes = users.filter(user => user.account.type === 'cso')
  let dp = 0
  let cso = 0
  return users.map((_, i) => {
    const target = Math.round((i + 1) * producers.length / users.length)
    return dp < target ? producers[dp++] : schemes[cso++]
  })
}

export function browserDispatcher(users, run) {
  const rotation = browserRotation(users)
  const busy = new Set()
  return ({ index, stage, recordRequest }) => {
    const user = rotation[index % rotation.length]
    // Substituting a faster user would use that organisation's notes and
    // could change the producer/scheme mix. Record a missed start instead.
    if (busy.has(user)) return null
    busy.add(user)
    const iteration = Math.floor(index / rotation.length) + 1
    return Promise.resolve().then(() => run(user, stage, iteration, index, recordRequest)).finally(() => busy.delete(user))
  }
}
