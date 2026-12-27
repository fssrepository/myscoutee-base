import { resolveDeploymentPrivacyTokens } from './deployment-privacy-token.resolver';

describe('Deployment contact details in localized policies', () => {
  it('keeps a legacy deletion route readable with an absent suffix and literal punctuation', () => {
    const labels = {
      dataControllerLabel: 'Controller', privacyContactEmailLabel: 'Contact',
      contactNotPublished: 'No contact', deletionEmailPrefix: 'Write to', deletionEmailSuffix: '.'
    };
    Reflect.deleteProperty(labels, 'deletionEmailSuffix');
    const policy = resolveDeploymentPrivacyTokens(
      '{{deployment.privacy.contactDetails}}{{deployment.privacy.deletionEmailRoute}}',
      { configured: true, dataControllerName: 'Anita & Éva', privacyContactEmail: ' Help@Example.test ' },
      labels
    );
    expect(policy).toContain('<strong>Controller:</strong> Anita &amp; Éva');
    expect(policy).toContain('<p>Write to <a href="mailto:help@example.test">help@example.test</a></p>');
  });
});
