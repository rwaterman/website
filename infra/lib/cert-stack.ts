import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import type { StageConfig } from './site-config.ts';

export interface CertStackProps extends cdk.StackProps {
  stage: StageConfig;
}

// US comprehensively sanctioned jurisdictions (OFAC: CU, IR, KP, SY) plus RU and BY.
const BLOCKED_COUNTRY_CODES = ['CU', 'IR', 'KP', 'SY', 'RU', 'BY'];

function visibility(metricName: string): wafv2.CfnWebACL.VisibilityConfigProperty {
  return { cloudWatchMetricsEnabled: true, metricName, sampledRequestsEnabled: true };
}

/**
 * One stage's us-east-1 resources: the CloudFront certificate and the site distribution's
 * web ACL. The CloudFront Free plan requires a web ACL that no other distribution uses,
 * allows at most five rules, and has no challenge or CAPTCHA actions.
 */
export class CertStack extends cdk.Stack {
  public readonly certificate: acm.ICertificate;
  public readonly webAclArn: string;

  constructor(scope: Construct, id: string, props: CertStackProps) {
    super(scope, id, props);
    const { stage } = props;

    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: stage.hostedZoneId,
      zoneName: stage.zoneName,
    });

    // Keyed on the domain: a domain change must produce a new cross-region export, because
    // CDK's export writer never rewrites an existing export's value. RETAIN because the
    // distribution still references the old certificate during this stack's cleanup;
    // delete the orphan by hand afterwards.
    const certificate = new acm.Certificate(this, `Certificate ${stage.domainName}`, {
      domainName: stage.domainName,
      subjectAlternativeNames: stage.includeWww ? [`www.${stage.zoneName}`] : undefined,
      validation: acm.CertificateValidation.fromDns(zone),
    });
    certificate.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    this.certificate = certificate;

    const rules: wafv2.CfnWebACL.RuleProperty[] = [
      {
        name: 'BlockSanctionedCountries',
        priority: 0,
        action: { block: {} },
        statement: { geoMatchStatement: { countryCodes: BLOCKED_COUNTRY_CODES } },
        visibilityConfig: visibility(`website-${stage.envName}-geo-block`),
      },
      {
        name: 'SiteWideRateLimit',
        priority: 1,
        action: { block: {} },
        statement: { rateBasedStatement: { aggregateKeyType: 'IP', evaluationWindowSec: 600, limit: 1000 } },
        visibilityConfig: visibility(`website-${stage.envName}-rate`),
      },
      {
        name: 'AmazonIpReputationList',
        priority: 2,
        overrideAction: { none: {} },
        statement: { managedRuleGroupStatement: { vendorName: 'AWS', name: 'AWSManagedRulesAmazonIpReputationList' } },
        visibilityConfig: visibility(`website-${stage.envName}-ip-reputation`),
      },
    ];
    if (stage.enableContactForm) {
      // Stands in for the browser challenge, which the Free plan does not include.
      rules.push({
        name: 'ContactRateLimit',
        priority: 3,
        action: { block: {} },
        statement: {
          rateBasedStatement: {
            aggregateKeyType: 'IP',
            evaluationWindowSec: 600,
            limit: 10,
            scopeDownStatement: {
              byteMatchStatement: {
                fieldToMatch: { uriPath: {} },
                positionalConstraint: 'EXACTLY',
                searchString: '/api/contact',
                textTransformations: [{ priority: 0, type: 'LOWERCASE' }],
              },
            },
          },
        },
        visibilityConfig: visibility(`website-${stage.envName}-contact-rate`),
      });
    }

    const webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      defaultAction: { allow: {} },
      scope: 'CLOUDFRONT',
      // Keeps the feed token out of sampled requests.
      dataProtectionConfig: stage.enableFeed
        ? { dataProtections: [{ action: 'SUBSTITUTION', field: { fieldType: 'SINGLE_HEADER', fieldKeys: ['x-feed-token'] } }] }
        : undefined,
      visibilityConfig: visibility(`website-${stage.envName}`),
      rules,
    });
    this.webAclArn = webAcl.attrArn;

    new cdk.CfnOutput(this, 'CertificateArn', { value: certificate.certificateArn });
  }
}
