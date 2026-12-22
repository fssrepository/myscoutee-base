import type { ResolveFn, Router, Routes } from '@angular/router';

export function entryRedirect(router: Router, redirectUrl: string) {
  return router.createUrlTree(['/entry'], {
    queryParams: redirectUrl && redirectUrl !== '/' ? { redirect: redirectUrl } : undefined
  });
}

export function documentRoutes(content?: ResolveFn<void>): Routes {
  const loadComponent = () => import('./shared/ui/components/document-viewer/document-viewer.component')
    .then(module => module.DocumentViewerComponent);
  const documents = content ? { loadComponent, resolve: { content } } : { loadComponent };
  return [
    { ...documents, path: 'privacy-policy', data: { documentKind: 'privacy' } },
    { ...documents, path: 'terms', data: { documentKind: 'terms' } }
  ];
}
