import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { CertStack } from '../lib/cert-stack.ts';
import { SharedStack } from '../lib/shared-stack.ts';
import { SiteStack } from '../lib/site-stack.ts';
import { RedirectStack } from '../lib/redirect-stack.ts';
import { STAGES, REGION, EDGE_REGION, type StageConfig } from '../lib/site-config.ts';

const SUB_KEY = 'token.actions.githubusercontent.com:sub';

function buildStacks(stage: StageConfig, attachDomains = true): { site: Template; cert: Template } {
  const app = new cdk.App();
  const cert = new CertStack(app, 'Cert', {
    env: { account: stage.account, region: EDGE_REGION },
    crossRegionReferences: true,
    stage,
  });
  const stack = new SiteStack(app, 'Site', {
    env: { account: stage.account, region: REGION },
    crossRegionReferences: true,
    stage,
    certificate: cert.certificate,
    webAclArn: cert.webAclArn,
    attachDomains,
  });
  return { site: Template.fromStack(stack), cert: Template.fromStack(cert) };
}

function buildSiteStack(stage: StageConfig, attachDomains = true): Template {
  return buildStacks(stage, attachDomains).site;
}

function subjects(template: Template): unknown[] {
  const roles = template.findResources('AWS::IAM::Role');
  const found: unknown[] = [];
  for (const role of Object.values(roles)) {
    for (const statement of role.Properties.AssumeRolePolicyDocument.Statement) {
      if (statement.Condition?.StringEquals?.[SUB_KEY] !== undefined) {
        found.push(statement.Condition.StringEquals[SUB_KEY]);
      }
    }
  }
  return found;
}

for (const stage of [STAGES.dev, STAGES.prod]) {
  test(`${stage.envName} content roles trust only the matching environment of the website and the game`, () => {
    const template = buildSiteStack(stage);
    assert.deepEqual(subjects(template).sort(), [
      `repo:rwaterman/website:environment:${stage.envName}`,
      `repo:rwaterman@1875301/razewing@1510803490:environment:${stage.envName}`,
    ]);
    assert.ok(!JSON.stringify(template.toJSON()).includes('StringLike'));
  });
}

test('the game role can only write, and only under razewing/', () => {
  const template = buildSiteStack(STAGES.prod);
  const [roleId] = Object.keys(template.findResources('AWS::IAM::Role', { Properties: { RoleName: 'website-razewing-prod' } }));
  const statements = Object.values(template.findResources('AWS::IAM::Policy'))
    .filter((policy) => policy.Properties.Roles.some((role: { Ref: string }) => role.Ref === roleId))
    .flatMap((policy) => policy.Properties.PolicyDocument.Statement);
  const s3 = statements.filter((statement) => JSON.stringify(statement.Action).includes('s3:'));
  assert.equal(s3.length, 1);
  for (const action of [s3[0].Action].flat()) assert.match(action, /^s3:(PutObject\w*|Abort\*)$/);
  assert.match(JSON.stringify(s3[0].Resource), /"\/razewing\/\*"\]\]\}$/);
});

for (const stage of [STAGES.dev, STAGES.prod]) {
  test(`${stage.envName} subscribes its distribution and its own web ACL to the Free plan`, () => {
    const { site, cert } = buildStacks(stage);
    cert.resourceCountIs('AWS::WAFv2::WebACL', 1);
    const [webAcl] = Object.values(cert.findResources('AWS::WAFv2::WebACL'));
    assert.equal(webAcl.Properties.Scope, 'CLOUDFRONT');
    assert.ok(webAcl.Properties.Rules.length <= 5, 'the Free plan allows at most five rules');
    assert.ok(!JSON.stringify(webAcl).includes('Challenge'), 'the Free plan has no challenge action');
    site.resourceCountIs('AWS::CloudFront::Distribution', 1);
    const [[distributionId, distribution]] = Object.entries(site.findResources('AWS::CloudFront::Distribution'));
    const webAclId = distribution.Properties.DistributionConfig.WebACLId;
    assert.ok(webAclId);
    const [subscription] = Object.values(site.findResources('AWS::PricingPlanManager::Subscription'));
    assert.equal(subscription.Properties.PlanFamily, 'CloudFront');
    assert.equal(subscription.Properties.PlanTier, 'FREE');
    assert.deepEqual(subscription.Properties.ResourceArns[1], webAclId);
    assert.ok(JSON.stringify(subscription.Properties.ResourceArns[0]).includes(distributionId));
    assert.ok(!JSON.stringify(site.toJSON()).includes('/account/cloudfront-webacl-arn'));
  });
}

test('contact sender is contact@<zoneName>', () => {
  for (const [stage, sender] of [
    [STAGES.dev, 'contact@dev.rickwaterman.com'],
    [STAGES.prod, 'contact@rickwaterman.com'],
  ] as const) {
    buildSiteStack(stage).hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ SENDER_ADDRESS: sender }) },
    });
  }
});

test('attachDomains=true attaches aliases and creates Route 53 records', () => {
  const template = buildSiteStack(STAGES.prod);
  template.hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: Match.objectLike({ Aliases: ['rickwaterman.com', 'www.rickwaterman.com', 'razewing.rickwaterman.com'] }),
  });
  template.resourceCountIs('AWS::Route53::RecordSet', 6);
});

test('attachDomains=false yields a distribution with a certificate, no Aliases and no Route 53 records', () => {
  const template = buildSiteStack(STAGES.prod, false);
  const [distribution] = Object.values(template.findResources('AWS::CloudFront::Distribution'));
  const config = distribution.Properties.DistributionConfig;
  assert.ok(config.ViewerCertificate?.AcmCertificateArn, 'expected a certificate');
  assert.equal(config.Aliases, undefined);
  template.resourceCountIs('AWS::Route53::RecordSet', 0);
});

test('shared stack keeps only the infra deploy role, trusting the stage environment', () => {
  const app = new cdk.App();
  const stack = new SharedStack(app, 'Shared', {
    env: { account: STAGES.dev.account, region: REGION },
    crossRegionReferences: true,
    stage: STAGES.dev,
  });
  const template = Template.fromStack(stack);
  template.resourceCountIs('AWS::IAM::OIDCProvider', 0);
  template.resourceCountIs('AWS::SES::EmailIdentity', 0);
  template.resourceCountIs('AWS::SSM::Parameter', 0);
  template.hasResourceProperties('AWS::IAM::Role', { RoleName: 'website-infra-deploy' });
  assert.deepEqual(subjects(template), ['repo:rwaterman/website:environment:dev']);
  assert.ok(!JSON.stringify(template.toJSON()).includes('StringLike'));
});

test('redirect stack serves the legacy domain without a web ACL', () => {
  const app = new cdk.App();
  const stack = new RedirectStack(app, 'Redirect', {
    env: { account: STAGES.prod.account, region: EDGE_REGION },
    stage: STAGES.prod,
    attachDomains: true,
  });
  Template.fromStack(stack).hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: Match.objectLike({
      Aliases: ['rickgwaterman.com', '*.rickgwaterman.com'],
      WebACLId: Match.absent(),
    }),
  });
});

test('redirect stack with attachDomains=false has a certificate, no Aliases and no records', () => {
  const app = new cdk.App();
  const stack = new RedirectStack(app, 'Redirect', {
    env: { account: STAGES.prod.account, region: EDGE_REGION },
    stage: STAGES.prod,
    attachDomains: false,
  });
  const template = Template.fromStack(stack);
  const [distribution] = Object.values(template.findResources('AWS::CloudFront::Distribution'));
  assert.equal(distribution.Properties.DistributionConfig.Aliases, undefined);
  assert.ok(distribution.Properties.DistributionConfig.ViewerCertificate?.AcmCertificateArn);
  template.resourceCountIs('AWS::Route53::RecordSet', 0);
});
