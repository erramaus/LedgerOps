import type { RequestDetails, StandaloneDocument, StoredDocument } from '../../server/clientRequestStore'
import type { ClientDocument, ClientRequest } from './bookkeepingTypes'

export function requestViewData(details: RequestDetails, clientName: string): ClientRequest {
  const { request, messages, documents } = details
  const latestResponse = [...messages].reverse().find((message) => message.sender !== 'Bookkeeper')
  return {
    ...request,
    client: clientName,
    dateCreated: new Date(request.createdAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }),
    answer: latestResponse?.message,
    messages: messages.map((message) => ({
      id: message.id,
      sender: message.sender === 'Bookkeeper' ? 'Bookkeeper' : 'Client',
      senderLabel: message.sender === 'Simulated Client' ? 'Simulated Client' : message.sender === 'Recorded Client' ? 'Recorded Client' : 'Bookkeeper',
      sentAt: message.createdAt,
      message: message.message,
      documentIds: message.documentIds,
    })),
    documentIds: documents.map((document) => document.id),
  }
}

export function documentViewData(document: StoredDocument | StandaloneDocument, clientName: string): ClientDocument {
  return {
    ...document,
    client: clientName,
    date: document.date ?? '',
    uploadedAt: document.createdAt,
    uploadedBy: 'Bookkeeper',
    fixtureId: document.fixtureId ?? '',
    reviewStatus: document.reviewStatus ?? 'Pending Review',
    reviewStatusRecorded: document.reviewStatus !== undefined,
    ...('requestId' in document ? { requestId: document.requestId } : {}),
  }
}
