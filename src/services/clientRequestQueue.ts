import type { RequestScope } from '../../server/clientRequestStore'
import type { ClientRequest } from './bookkeepingTypes'
import { clientRequestService } from './clientRequestService'
import { requestViewData } from './clientRequestViewData'

export async function loadRequestQueue(source: RequestScope['source'], clients: Array<{ id: string; name: string }>): Promise<ClientRequest[]> {
  const groups = await Promise.all(clients.map(async (client) => {
    const list = await clientRequestService.list({ source, clientId: client.id })
    return list.requests.map((request) => requestViewData({ request, messages: [], documents: [], activity: [] }, client.name))
  }))
  const requests = groups.flat()
  if (new Set(requests.map((request) => request.id)).size !== requests.length) {
    throw new Error('The server returned duplicate request IDs.')
  }
  return requests
}
